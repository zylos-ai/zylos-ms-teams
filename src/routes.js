import express from 'express';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { getConfig, getCredentials, getPublicUrl, resolveRouteConfig } from './lib/config.js';
import { escapeHtml } from './lib/format.js';
import { getConversationReference } from './lib/conversation-store.js';
import { isGraphEnabled, acquireTokenForScope } from './lib/graph.js';
import { buildAuthUrl, consumeState, exchangeCode, hasAuth, sendReaction, removeReaction } from './lib/delegated-auth.js';
import { validateClientState } from './lib/channel-subscriptions.js';
import { recordSentMessage } from './lib/sent-message-cache.js';
import { botConnectorErrorMessage, readActivityIdFromResponse } from './lib/bot-connector.js';
import { parseEndpoint, readNativeImages, validateC4Delivery } from './lib/outbound-delivery.js';
import { findLoggedMessage, outboundDecision } from './lib/outbound-policy.js';

function sanitizePrefix(raw) {
  if (!raw) return '';
  const prefix = raw.replace(/\/$/, '');
  if (!prefix) return '';
  if (!prefix.startsWith('/')) return '';
  if (/\/\/|[?#%\\]|\.\.|\p{Cc}|\s|[<>"'`&]/u.test(prefix)) return '';
  return prefix;
}

export function buildRedirectUri(req) {
  const publicUrl = getPublicUrl();
  if (publicUrl) {
    try {
      const parsed = new URL(publicUrl);
      if (parsed.protocol !== 'https:') {
        console.warn('[ms-teams/auth] MSTEAMS_PUBLIC_URL is not HTTPS, falling back to headers');
      } else {
        const base = `${parsed.origin}${parsed.pathname.replace(/\/$/, '')}`;
        return `${base}/auth/callback`;
      }
    } catch {}
  }
  const protocol = req.headers['x-forwarded-proto'] || req.protocol;
  const host = req.headers['x-forwarded-host'] || req.headers['host'];
  const prefix = sanitizePrefix(req.headers['x-forwarded-prefix']);
  return `${protocol}://${host}${prefix}/auth/callback`;
}

/**
 * Register all HTTP routes on the Express app.
 *
 * @param {object} expressApp - Express application
 * @param {object} deps - Shared dependencies
 * @param {string} deps.internalToken - Token for internal endpoint auth
 * @param {object} deps.teamsApp - Teams SDK app instance
 * @param {string} deps.botName - Bot display name
 * @param {Map} deps.reactionContextCache
 * @param {Map} deps.pendingReactions
 * @param {Function} deps.persistReactionCache
 * @param {Function} deps.recordHistoryEntry
 * @param {Function} deps.handleChannelNotification
 * @param {Function} deps.stopTyping
 */
export function registerRoutes(expressApp, deps) {
  const {
    internalToken,
    teamsApp,
    botName,
    reactionContextCache,
    pendingReactions,
    persistReactionCache,
    recordHistoryEntry,
    handleChannelNotification,
    stopTyping,
  } = deps;

  // ── Internal send endpoint ──

  expressApp.use('/internal/send', express.json());
  expressApp.post('/internal/send', async (req, res) => {
    const token = req.headers['x-internal-token'];
    if (!token || token !== internalToken) {
      return res.status(403).json({ error: 'unauthorized' });
    }

    let { conversationId, text, type, replyToId, attachments } = req.body || {};
    const { c4Packet, returnActivityId, requireReply } = req.body || {};
    let nativeEndpoint;
    if (Object.hasOwn(req.body || {}, 'c4Packet')) {
      try {
        if (!await validateC4Delivery(c4Packet)) {
          return res.status(400).json({ error: 'Teams C4 packet does not match a stored outbound message' });
        }
      } catch {
        return res.status(500).json({ error: 'Cannot validate Teams delivery against the C4 store' });
      }
      if (!Object.hasOwn(c4Packet, 'attachments')) return res.json({ ok: true });
      nativeEndpoint = parseEndpoint(c4Packet.endpoint_id);
      conversationId = nativeEndpoint.conversationId;
      type = nativeEndpoint.type || 'dm';
      replyToId = nativeEndpoint.msg;
      text = c4Packet.content;
      attachments = c4Packet.attachments;
    }
    if (!conversationId || (!text && !attachments?.length)) {
      return res.status(400).json({ error: 'missing conversationId or message content' });
    }

    try {
      const baseConvId = conversationId.split(';')[0];
      const reference = await getConversationReference(baseConvId) || await getConversationReference(conversationId);
      if (!reference) {
        return res.status(404).json({ error: 'no conversation reference found' });
      }

      const config = getConfig();
      if (nativeEndpoint) {
        const decision = outboundDecision(config, nativeEndpoint, { ref: reference, findMessage: findLoggedMessage });
        if (!config.enabled || decision.reason || decision.replyOnly) {
          return res.status(403).json({ error: 'outbound blocked: native media is not allowed for this destination' });
        }
        try {
          attachments = await readNativeImages(attachments);
        } catch (err) {
          return res.status(400).json({ error: err.reason ? 'Teams attachment source is not readable or allowed' : err.message });
        }
      }
      stopTyping(conversationId);
      const routeConfig = resolveRouteConfig(type || 'dm', conversationId, config);
      // requireReply: the outbound policy only allowed this send as a threaded
      // channel reply; never degrade it to a plain post.
      const effectiveReplyToId = requireReply ? replyToId : (routeConfig.replyStyle === 'new' ? '' : replyToId);
      if (requireReply && (type !== 'channel' || !effectiveReplyToId || !reference.serviceUrl)) {
        return res.status(400).json({ error: 'reply required but this send cannot be delivered as a threaded channel reply' });
      }
      let activityId = '';
      const useBotConnector = returnActivityId || (type === 'channel' && effectiveReplyToId && reference.serviceUrl);

      if (useBotConnector) {
        if (!reference.serviceUrl) {
          throw new Error('conversation reference has no serviceUrl');
        }
        const botToken = await acquireTokenForScope('botframework');
        const serviceUrl = reference.serviceUrl.replace(/\/$/, '');
        const activity = {
          type: 'message',
          text: text || '',
          textFormat: 'markdown',
          conversation: { id: type === 'channel' ? conversationId : baseConvId },
        };
        if (type === 'channel' && effectiveReplyToId) activity.replyToId = effectiveReplyToId;
        if (attachments?.length) activity.attachments = attachments;
        const targetConvId = type === 'channel' ? conversationId : baseConvId;
        const apiUrl = `${serviceUrl}/v3/conversations/${encodeURIComponent(targetConvId)}/activities`;
        const apiRes = await fetch(apiUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${botToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(activity),
          signal: AbortSignal.timeout(30_000),
        });
        if (!apiRes.ok) {
          throw new Error(await botConnectorErrorMessage(apiRes));
        }
        const connectorActivityId = await readActivityIdFromResponse(apiRes);
        recordSentMessage(conversationId, connectorActivityId);
        if (returnActivityId) {
          activityId = connectorActivityId;
          if (!activityId) {
            throw new Error('Bot Connector API did not return an activity id');
          }
        }
      } else {
        const activity = { type: 'message', text: text || '', textFormat: 'markdown' };
        if (attachments?.length) activity.attachments = attachments;
        const result = await teamsApp.send(baseConvId, activity);
        recordSentMessage(baseConvId, result?.id || result?.activityId);
      }

      recordHistoryEntry(conversationId, {
        timestamp: new Date().toISOString(),
        message_id: activityId || `bot:${Date.now()}`,
        user_id: 'bot',
        user_name: botName,
        text: (text || (nativeEndpoint ? '[image]' : '[card]')).substring(0, 500),
      });

      const result = { ok: true };
      if (returnActivityId) result.activityId = activityId;
      res.json(result);
    } catch (err) {
      console.error(`[ms-teams] Internal send error: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  // ── Internal media send endpoint ──

  expressApp.use('/internal/send-media', express.json());
  expressApp.post('/internal/send-media', async (req, res) => {
    const token = req.headers['x-internal-token'];
    if (!token || token !== internalToken) {
      return res.status(403).json({ error: 'unauthorized' });
    }

    const { conversationId, mediaType, filePath } = req.body || {};
    if (!conversationId || !filePath) {
      return res.status(400).json({ error: 'missing conversationId or filePath' });
    }

    const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
    try {
      let stat;
      try {
        stat = await fsp.stat(filePath);
      } catch (statErr) {
        return res.status(404).json({ error: 'file not found' });
      }

      if (stat.size > MAX_MEDIA_BYTES) {
        return res.status(413).json({ error: `file exceeds ${MAX_MEDIA_BYTES} byte limit` });
      }

      const reference = await getConversationReference(conversationId);
      if (!reference) {
        return res.status(404).json({ error: 'no conversation reference found' });
      }

      if (mediaType === 'image') {
        const imageData = await fsp.readFile(filePath);
        const ext = path.extname(filePath).slice(1) || 'png';
        const base64 = imageData.toString('base64');
        const contentUrl = `data:image/${ext};base64,${base64}`;

        await teamsApp.send(conversationId, {
          type: 'message',
          text: '',
          attachments: [{
            contentType: `image/${ext}`,
            contentUrl,
            name: path.basename(filePath),
          }],
        });
      } else {
        const fileName = path.basename(filePath);
        await teamsApp.send(conversationId, {
          type: 'message',
          text: `📎 ${fileName}`,
        });
      }

      res.json({ ok: true });
    } catch (err) {
      console.error(`[ms-teams] Internal send-media error: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  // ── Health check ──

  expressApp.get('/health', (req, res) => {
    const healthConfig = getConfig();
    const credentials = getCredentials();
    res.json({
      status: 'ok',
      service: 'zylos-ms-teams',
      uptime: Math.floor(process.uptime()),
      hasCredentials: !!(credentials.appId && credentials.appPassword),
      hasGraph: isGraphEnabled(),
      groupPolicy: healthConfig.groupPolicy || 'allowlist',
      dmPolicy: healthConfig.dmPolicy || 'owner'
    });
  });

  // ── Delegated Auth: OAuth callback ──

  expressApp.get('/auth/callback', async (req, res) => {
    const { code, state, error, error_description } = req.query;

    if (error) {
      console.error(`[ms-teams/auth] OAuth error: ${error} — ${error_description}`);
      return res.status(400).send(`Authentication failed: ${escapeHtml(error_description || error)}`);
    }

    if (!code || !state) {
      return res.status(400).send('Missing code or state parameter.');
    }

    const consumed = consumeState(state);
    if (!consumed) {
      return res.status(400).send('Invalid or expired state. Please try signing in again.');
    }

    try {
      const { aadObjectId, displayName } = await exchangeCode(code, consumed.redirectUri);
      res.send(`<html><body style="font-family:system-ui;text-align:center;padding:60px"><h2>Signed in successfully</h2><p>${escapeHtml(displayName)}, your delegated auth is now active.</p><p>You can close this tab and return to Teams.</p></body></html>`);
    } catch (err) {
      console.error(`[ms-teams/auth] Token exchange failed: ${err.message}`);
      res.status(500).send('Authentication failed. Please try again.');
    }
  });

  expressApp.get('/auth/sign-in', (req, res) => {
    const redirectUri = buildRedirectUri(req);

    try {
      const { url } = buildAuthUrl(redirectUri);
      res.redirect(url);
    } catch (err) {
      res.status(500).send(`Failed to build auth URL: ${err.message}`);
    }
  });

  // ── Internal reaction endpoint ──

  expressApp.use('/internal/react', express.json());
  expressApp.post('/internal/react', async (req, res) => {
    const token = req.headers['x-internal-token'];
    if (!token || token !== internalToken) {
      return res.status(403).json({ error: 'unauthorized' });
    }

    const config = getConfig();
    const { conversationId, messageId, reactionType, aadObjectId, conversationType, teamId, channelId, action } = req.body || {};

    if (action === 'remove-all' && conversationId && reactionType) {
      const pending = pendingReactions.get(conversationId) || [];
      pendingReactions.delete(conversationId);
      if (pending.length === 0) return res.json({ ok: true, removed: 0 });

      const authUser = aadObjectId || config.owner?.aadObjectId;
      if (!authUser || !hasAuth(authUser)) {
        return res.status(400).json({ error: 'no delegated auth available' });
      }

      let removed = 0;
      for (const entry of pending) {
        try {
          let rTeamId, rChannelId;
          if (entry.conversationType === 'channel') {
            const cached = reactionContextCache.get(entry.messageId);
            if (cached) { rTeamId = cached.teamId; rChannelId = cached.channelId; }
          }
          const act = rTeamId ? { channelData: { team: { aadGroupId: rTeamId, id: rTeamId }, channel: { id: rChannelId }, teamsChannelId: rChannelId } } : (entry.activity || {});
          await removeReaction({
            aadObjectId: authUser,
            conversationType: entry.conversationType || 'group',
            conversationId,
            messageId: entry.messageId,
            reactionType,
            activity: act,
          });
          removed++;
        } catch (err) {
          console.debug(`[ms-teams] Remove pending reaction ${entry.messageId}: ${err.message}`);
        }
      }
      return res.json({ ok: true, removed });
    }

    if (!conversationId || !messageId || !reactionType) {
      return res.status(400).json({ error: 'missing conversationId, messageId, or reactionType' });
    }

    const authUser = aadObjectId || config.owner?.aadObjectId;
    if (!authUser || !hasAuth(authUser)) {
      return res.status(400).json({ error: 'no delegated auth available — user must sign in first' });
    }

    try {
      let resolvedTeamId = teamId;
      let resolvedChannelId = channelId;
      if (conversationType === 'channel' && !resolvedTeamId) {
        const cached = reactionContextCache.get(messageId);
        if (cached) {
          resolvedTeamId = cached.teamId;
          resolvedChannelId = cached.channelId;
        }
      }
      const activity = resolvedTeamId ? { channelData: { team: { aadGroupId: resolvedTeamId, id: resolvedTeamId }, channel: { id: resolvedChannelId }, teamsChannelId: resolvedChannelId } } : {};
      const reactionFn = action === 'remove' ? removeReaction : sendReaction;
      await reactionFn({
        aadObjectId: authUser,
        conversationType: conversationType || 'group',
        conversationId,
        messageId,
        reactionType,
        activity,
      });
      if (action === 'remove') {
        const pending = pendingReactions.get(conversationId);
        if (pending) {
          const idx = pending.findIndex(e => e.messageId === messageId);
          if (idx !== -1) pending.splice(idx, 1);
          if (pending.length === 0) pendingReactions.delete(conversationId);
        }
      }
      res.json({ ok: true });
    } catch (err) {
      console.error(`[ms-teams] Internal react error: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  // ── Graph Change Notifications (channel smart mode) ──

  expressApp.use('/api/notifications', express.json());
  expressApp.post('/api/notifications', async (req, res) => {
    if (req.query.validationToken) {
      console.log('[ms-teams/subs] Validation handshake received');
      res.set('Content-Type', 'text/plain');
      return res.status(200).send(req.query.validationToken);
    }

    res.status(202).send();

    const notifications = req.body?.value || [];
    for (const notification of notifications) {
      if (!validateClientState(notification.clientState)) {
        console.warn(`[ms-teams/subs] Notification rejected: invalid clientState`);
        continue;
      }
      try {
        await handleChannelNotification(notification);
      } catch (err) {
        console.error(`[ms-teams/subs] Notification error: ${err.message}`);
      }
    }
  });
}

#!/usr/bin/env node
/**
 * C4 Communication Bridge Interface for zylos-ms-teams
 *
 * Usage:
 *   ./send.js <endpoint> "message text"
 *
 * Exit codes:
 *   0 - Success
 *   1 - Error
 */

import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
dotenv.config({ path: path.join(process.env.HOME, 'zylos/.env') });

import { getConfig, DATA_DIR, resolveRouteConfig } from '../src/lib/config.js';
import { splitMarkdownMessage } from '../src/lib/markdown-split.js';
import { parseCardMarker } from '../src/lib/card-send.js';
import { getConversationReference } from '../src/lib/conversation-store.js';
import { outboundDecision, findLoggedMessage } from '../src/lib/outbound-policy.js';
import { parseEndpoint } from '../src/lib/outbound-delivery.js';

const MAX_LENGTH = 4000;

const args = process.argv.slice(2);
let packet;
try {
  if (args.length === 1 || (args.length === 0 && process.stdin.isTTY)) {
    throw new Error('Usage: send.js <endpoint> <message> or send a C4 delivery packet on stdin');
  }
  if (args.length === 0) {
    packet = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (packet?.version !== 1 || packet.channel !== 'ms-teams' ||
        typeof packet.endpoint_id !== 'string' || !packet.endpoint_id ||
        typeof packet.content !== 'string') throw new Error('Invalid Teams C4 delivery packet');
  }
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}

const message = packet ? packet.content : args.slice(1).join(' ');
const parsedEndpoint = parseEndpoint(packet ? packet.endpoint_id : args[0]);
const hasNativeAttachments = !!packet && Object.hasOwn(packet, 'attachments');

const config = getConfig();
if (!config.enabled && (hasNativeAttachments || message.trim() !== '[SKIP]')) {
  console.error('Error: ms-teams is disabled in config');
  process.exit(1);
}

const routeConfig = resolveRouteConfig(parsedEndpoint.type || 'dm', parsedEndpoint.conversationId, config);
// Set by assertOutboundAllowed: the send is only allowed as a threaded reply
// to parsedEndpoint.msg (every chunk, no plain-send fallback, no media).
let replyOnly = false;
function threadedReplyToId() {
  if (replyOnly) return parsedEndpoint.msg;
  if (routeConfig.replyStyle === 'new') return null;
  return parsedEndpoint.msg || null;
}

function readInternalToken() {
  try {
    return fs.readFileSync(path.join(DATA_DIR, '.internal-token'), 'utf8').trim();
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function sendViaInternal(conversationId, text, { replyToId, attachments, returnActivityId, c4Packet } = {}) {
  const port = config.port || 3978;
  const payload = c4Packet ? { c4Packet } : {
    conversationId,
    text,
    type: parsedEndpoint.type || 'dm',
  };
  if (replyToId) payload.replyToId = replyToId;
  if (attachments?.length) payload.attachments = attachments;
  if (returnActivityId) payload.returnActivityId = true;
  if (replyOnly) payload.requireReply = true;

  const maxRetries = 2;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const internalToken = readInternalToken();
    if (!internalToken) {
      throw new Error('Internal token not found. Is the ms-teams service running?');
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), hasNativeAttachments ? 45_000 : 15_000);

    try {
      const response = await fetch(`http://127.0.0.1:${port}/internal/send`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Token': internalToken
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      if (response.status === 429 && attempt < maxRetries) {
        const retryAfter = parseInt(response.headers.get('retry-after') || '5', 10);
        console.warn(`[ms-teams] Rate limited, retrying in ${retryAfter}s`);
        clearTimeout(timeout);
        await sleep(retryAfter * 1000);
        continue;
      }

      const result = await response.json();
      if (!response.ok) {
        throw new Error(result.error || `HTTP ${response.status}`);
      }
      return result;
    } finally {
      clearTimeout(timeout);
    }
  }
}

const MEDIA_PREFIXES = ['[MEDIA:image]', '[MEDIA:file]'];

function parseMediaPrefix(text) {
  for (const prefix of MEDIA_PREFIXES) {
    if (text.startsWith(prefix)) {
      const mediaType = prefix === '[MEDIA:image]' ? 'image' : 'file';
      const filePath = text.slice(prefix.length).trim();
      return { mediaType, filePath };
    }
  }
  return null;
}

async function sendMedia(mediaType, filePath) {
  const { conversationId } = parsedEndpoint;
  const port = config.port || 3978;
  const body = JSON.stringify({
    conversationId,
    mediaType,
    filePath,
    type: parsedEndpoint.type || 'dm'
  });

  const maxRetries = 2;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const internalToken = readInternalToken();
    if (!internalToken) {
      throw new Error('Internal token not found. Is the ms-teams service running?');
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);

    try {
      const response = await fetch(`http://127.0.0.1:${port}/internal/send-media`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Token': internalToken
        },
        body,
        signal: controller.signal
      });

      if (response.status === 429 && attempt < maxRetries) {
        const retryAfter = parseInt(response.headers.get('retry-after') || '5', 10);
        console.warn(`[ms-teams] Rate limited on media send, retrying in ${retryAfter}s`);
        clearTimeout(timeout);
        await sleep(retryAfter * 1000);
        continue;
      }

      const result = await response.json();
      if (!response.ok) {
        throw new Error(result.error || `HTTP ${response.status}`);
      }
      return result;
    } finally {
      clearTimeout(timeout);
    }
  }
}

async function sendText(text) {
  const chunks = splitMarkdownMessage(text, MAX_LENGTH);
  const { conversationId } = parsedEndpoint;
  const triggerMsgId = threadedReplyToId();

  if (chunks.length <= 1) {
    const opts = {};
    if (triggerMsgId) opts.replyToId = triggerMsgId;
    await sendViaInternal(conversationId, chunks[0] || '', opts);
    return;
  }

  // Multi-chunk: request the activity ID for the first chunk, then send the rest normally.
  try {
    await sendViaInternal(conversationId, chunks[0], {
      replyToId: triggerMsgId || undefined,
      returnActivityId: true,
    });
  } catch (err) {
    if (replyOnly) throw err;
    const opts = {};
    if (triggerMsgId) opts.replyToId = triggerMsgId;
    await sendViaInternal(conversationId, chunks[0], opts);
  }

  for (let i = 1; i < chunks.length; i++) {
    await sleep(500);
    await sendViaInternal(conversationId, chunks[i], replyOnly ? { replyToId: triggerMsgId } : {});
  }

  console.log(`Sent ${chunks.length} chunks`);
}

async function sendCard(attachment) {
  const { conversationId } = parsedEndpoint;
  const opts = { attachments: [attachment] };
  const triggerMsgId = threadedReplyToId();
  if (triggerMsgId) opts.replyToId = triggerMsgId;
  await sendViaInternal(conversationId, '', opts);
}

async function removeThinkingReaction() {
  const internalToken = readInternalToken();
  if (!internalToken) return;
  const port = config.port || 3978;
  try {
    await fetch(`http://127.0.0.1:${port}/internal/react`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Token': internalToken },
      body: JSON.stringify({
        conversationId: parsedEndpoint.conversationId,
        reactionType: '💬',
        action: 'remove-all',
      }),
    });
  } catch {}
}

async function assertOutboundAllowed() {
  // Same lookup order as /internal/send, so the checked conversation is the
  // one the message would go to. Its real type comes from the stored ref.
  const id = parsedEndpoint.conversationId || '';
  const ref = await getConversationReference(id.split(';')[0]) || await getConversationReference(id);
  const decision = outboundDecision(config, parsedEndpoint, {
    ref,
    findMessage: (conversationId, messageId) => findLoggedMessage(conversationId, messageId),
  });
  if (decision.reason) throw new Error(`outbound blocked: ${decision.reason}`);
  replyOnly = !!decision.replyOnly;
}

async function send() {
  try {
    if (packet && !hasNativeAttachments) {
      await sendViaInternal(parsedEndpoint.conversationId, message, { c4Packet: packet });
    }
    if (!hasNativeAttachments && message.trim() === '[SKIP]') {
      // Preserve the legacy best-effort cleanup timeout.
      setTimeout(() => process.exit(0), 3000);
      await removeThinkingReaction();
      process.exit(0);
    }
    await assertOutboundAllowed();
    if (hasNativeAttachments) {
      if (replyOnly) throw new Error('outbound blocked: media cannot be sent as a threaded reply here');
      await sendViaInternal(parsedEndpoint.conversationId, message, { c4Packet: packet });
    } else {
      const media = parseMediaPrefix(message);
      if (media && replyOnly) {
        throw new Error('outbound blocked: media cannot be sent as a threaded reply here; only text replies to the owner message are allowed');
      }
      if (media) {
        await sendMedia(media.mediaType, media.filePath);
      } else {
        const card = parseCardMarker(message);
        if (card) {
          await sendCard(card);
        } else {
          await sendText(message);
        }
      }
    }
    await removeThinkingReaction();
    console.log('Message sent successfully');
    process.exit(0);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

send();

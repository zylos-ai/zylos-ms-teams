---
name: ms-teams
version: 0.2.0
description: >-
  Microsoft Teams communication channel.
  Use when: (1) replying to Teams messages (DM or group/channel @mentions),
  (2) sending proactive messages to Teams users or groups,
  (3) managing DM access control (dmPolicy: open/allowlist/owner/pairing/disabled, dmAllowFrom list),
  (4) managing group/channel access control (groupPolicy, per-conversation allowFrom),
  (5) configuring the bot (admin CLI, credentials, sovereign cloud, reply style),
  (6) troubleshooting Teams bot or service issues with doctor diagnostics.
  Config at ~/zylos/components/ms-teams/config.json. Service: pm2 zylos-ms-teams.
type: communication

c4:
  delivery: stdin
c4_capabilities:
  attachments: true

lifecycle:
  npm: true
  service:
    type: pm2
    name: zylos-ms-teams
    entry: src/index.js
  data_dir: ~/zylos/components/ms-teams
  hooks:
    configure: hooks/configure.js
    post-install: hooks/post-install.js
    pre-upgrade: hooks/pre-upgrade.js
    post-upgrade: hooks/post-upgrade.js
  preserve:
    - config.json
    - conversations.json
    - delegated-tokens.json
    - dm-pairing.json
    - allowlist-resolution.json
    - conversation-activity.json
    - seen-dm-users.json
    - reaction-cache.json
    - channel-subscriptions.json
    - data/
    - logs/

upgrade:
  repo: zylos-ai/zylos-ms-teams
  branch: main

config:
  required:
    - name: MSTEAMS_APP_ID
      description: "Azure Bot Registration App ID (Microsoft App ID from Azure portal)"
    - name: MSTEAMS_APP_PASSWORD
      description: "Azure Bot Registration App Password (client secret)"
      sensitive: true
  optional:
    - name: MSTEAMS_TENANT_ID
      description: "Azure AD Tenant ID (for single-tenant bots)"
    - name: MSTEAMS_PUBLIC_URL
      description: "Canonical public HTTPS URL including base path (e.g. https://bot.example.com/ms-teams). Used for OAuth redirects and Graph subscriptions. Falls back to x-forwarded-* headers if not set."
    - name: MSTEAMS_CLOUD
      description: "Microsoft cloud environment for token and Graph endpoints (public, gcc, gccHigh, dod, china)."
    - name: MSTEAMS_APP_CATALOG_ID
      description: "Teams app catalog ID used for deterministic DM reaction mapping. Config value teamsAppCatalogId takes precedence."

next-steps: "BEFORE starting the service: 1) Run 'zylos configure ms-teams' to set credentials (stored in config.json; legacy .env values are also read as fallback). 2) Optionally set MSTEAMS_TENANT_ID for single-tenant bots and MSTEAMS_PUBLIC_URL for OAuth/subscriptions. 3) Configure the messaging endpoint in Azure Bot Registration to point to https://{domain}/ms-teams/api/messages. 4) Start the service (pm2 restart zylos-ms-teams)."

http_routes:
  - path: /ms-teams/api/messages
    type: reverse_proxy
    target: localhost:3978
    strip_prefix: /ms-teams
  - path: /ms-teams/api/notifications
    type: reverse_proxy
    target: localhost:3978
    strip_prefix: /ms-teams
  - path: /ms-teams/auth/*
    type: reverse_proxy
    target: localhost:3978
    strip_prefix: /ms-teams
  - path: /ms-teams/health
    type: reverse_proxy
    target: localhost:3978
    strip_prefix: /ms-teams

dependencies:
  - comm-bridge
---

# Microsoft Teams

Microsoft Teams communication channel for zylos.

Depends on: comm-bridge (C4 message routing). Optional: voice-asr (auto-detected via ~/zylos/bin/transcribe; disabled gracefully when absent).

Supports DMs, group chats, Teams channels, smart mode, voice transcription, delegated-auth reactions, DM pairing approval, welcome cards, inbound debounce, sovereign cloud endpoints, and diagnostics.

## Sending Messages

```bash
# Via C4 bridge (standard path — always use stdin form)
cat <<'EOF' | node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js "ms-teams" "<conversationId>|type:dm|user:<aadObjectId>"
Hello!
EOF
```

Direct send (bypasses C4 logging, for testing only):
```bash
node ~/zylos/.claude/skills/ms-teams/scripts/send.js "<endpoint>" "Hello!"
```

## Session Groups (multi-session Core)

With a zylos-core that supports multi-session, each inbound message carries a
session group, so every Teams conversation gets its own conversation thread.
Replies still go through the same `reply via` path.

| Conversation | Session group | Example |
|---|---|---|
| Personal chat | `dm-<conversation id>` | `dm-_3` (long ids use a stored short id) |
| Group chat | `group-<conversation id>` | `group-19:3b1c...5e_athread.v2` |
| Channel post (reply chain) | `channel-<conversation id>` (includes `;messageid=`) | `channel-19:9f8e..._athread.tacv2_smessageid_e1731234567890` |
| DM pairing notices | `admin` | `admin` |

- Ids are escaped reversibly for Core (`_`→`__`, `@`→`_a`, `;`→`_s`, `=`→`_e`,
  `/`→`_f`, `+`→`_p`, `,`→`_c`, other bytes `_xHH`). A name over 95 characters
  gets a short id (`<prefix>-_<n>`) assigned once by the receiver and kept in
  `session-groups.json` (plus a `.bak` copy); never truncated or hashed.
- Short ids are never reused. New numbers start at least at the current time
  in milliseconds, so a lost store cannot hand an old id to a new
  conversation. A corrupt or invalid store is never treated as empty or
  overwritten: inbound messages for long-id conversations are refused (the
  sender gets a "try again later" notice) until an operator repairs it, e.g.
  from `session-groups.json.bak`.
- Each channel post is its own group, including posts the bot only sees via
  smart-mode subscriptions: a top-level post uses `<channel>;messageid=<post>`
  and its replies land in the same group. To group a whole channel instead,
  change only `conversationKey` in `src/lib/session-group.js` (plan with Core:
  names are fixed once live).
- The group is resolved (and stored) only if the installed Core lists
  `--session-group` in `c4-receive-options.json`; older Cores behave exactly
  as before.
- **`admin` thread (DM pairing notices):** this thread cannot reply to its
  endpoint (`admin|type:dm-pairing` is denied outbound) and does not see the
  owner's DM thread. Do not try to reply there: the notice is informational,
  and the owner approves or denies with `admin.js dm-approve` / `dm-deny`
  (or `dm-pending` to list), typically from their own DM thread.

```bash
node ~/zylos/.claude/skills/ms-teams/scripts/session-group.js "<endpoint>"
```

## Outbound Policy

`send.js` checks the destination before sending. DM vs group vs channel is
the **real** conversation type stored from Teams on inbound
(`conversationType`: personal / groupChat / channel), never the endpoint's
`type:`. A declared type that differs, an unknown conversation, or an unknown
stored type is blocked.
- **DM:** the person in that personal chat must pass the inbound DM policy
  (owner first; `dmPolicy: disabled` blocks all).
- **Group chat / channel:** allowed when inbound access allows the
  conversation. `groupPolicy: disabled` blocks all, as inbound does.
- **Owner-reply exception:** in a group chat or channel not otherwise
  allowed (inbound still accepts the owner there), a reply to an accepted
  owner message in that same conversation from the last 7 days (`msg:` in the
  endpoint, proven by an `accepted` record in the component's inbound log) is
  allowed. Proactive sends (no `msg:`), replies to non-owner or older
  messages, and anything under `groupPolicy: disabled` are blocked.
  - **Channel:** every chunk is sent as a threaded reply to that message
    (even with `replyStyle: new`), never as a plain post; media is refused.
  - **Group chat:** Teams has no reply threads there, so the reply is a
    normal post.
- Blocked sends exit 1 with `outbound blocked`; nothing is sent.

## Media Messages

Send attachments per the comm-bridge rules. Teams sends supported images as
inline attachments in a single activity with the optional message body.
Native delivery supports up to 10 images with a combined size of up to 25 MiB.
The channel owner-reply exception permits text only.

Native document delivery returns an error before sending any part of the
message. Personal chat document uploads require a file consent flow. Group
and channel document uploads require a Microsoft Graph file integration.
On older Core versions, legacy media messages still deliver inline images
and display document filenames as text.

## On-Demand Attachment Download

For smart-mode conversations, attachments may not be included in the webhook payload. Use the on-demand download script:

```bash
node ~/zylos/.claude/skills/ms-teams/scripts/download-attachments.js <conversationId> <messageId>
```

## Admin CLI

Manage bot configuration via `admin.js`:

```bash
ADM="node ~/zylos/.claude/skills/ms-teams/src/admin.js"

# General
$ADM show                                       # Show full config
$ADM show-owner                                  # Show current owner
$ADM help                                        # Show all commands

# DM Access Control
$ADM set-dm-policy <open|allowlist|owner|pairing|disabled> # Set DM policy
$ADM list-dm-allow                                # Show DM policy + allowFrom list
$ADM add-dm-allow <aad_object_id>                 # Add user to dmAllowFrom
$ADM remove-dm-allow <aad_object_id>              # Remove user from dmAllowFrom
$ADM dm-pending                                   # List pending DM pairing requests
$ADM dm-approve <aad_object_id>                   # Approve pending DM access
$ADM dm-deny <aad_object_id> [reason]             # Deny pending DM access
$ADM set-dm-welcome <message>                     # Set first-contact DM welcome message
$ADM show-dm-welcome                              # Show first-contact DM welcome message

# Group Chat Management
$ADM list-groups                                  # List all configured group chats
$ADM add-group <conv_id> <name> [mode]            # Add a group chat (mode: mention|smart)
$ADM remove-group <conversation_id>               # Remove a group chat
$ADM set-group-policy <disabled|allowlist|open>    # Set group policy
$ADM set-group-mode <conv_id> <mention|smart>      # Set group chat mode
$ADM add-group-allow <conv_id> <aad_id>           # Add user to per-group allowFrom
$ADM remove-group-allow <conv_id> <aad_id>        # Remove user from per-group allowFrom
$ADM list-group-allow <conv_id>                   # Show per-group allowFrom list

# Channel Management
$ADM list-channels                                # List all configured channels
$ADM add-channel <channelId> <teamId> <name>      # Add a channel
$ADM remove-channel <channelId>                   # Remove a channel
$ADM set-channel-mode <channelId> <mention|smart>  # Set channel mode
$ADM add-channel-allow <chId> <aad_id>            # Add user to per-channel allowFrom
$ADM remove-channel-allow <chId> <aad_id>         # Remove user from per-channel allowFrom
$ADM list-channel-allow <chId>                    # Show per-channel allowFrom list

# Diagnostics
$ADM doctor                                       # Run configuration and connectivity diagnostics
$ADM graph-status                                 # Show Graph API configuration state

# Delegated Auth (reactions)
$ADM auth-status                                  # Show delegated auth users
$ADM auth-url <base-url>                          # Generate sign-in URL
$ADM auth-revoke <aad_object_id>                  # Revoke delegated auth for a user
```

After changes, restart: `pm2 restart zylos-ms-teams`

## Config Location

- Config: `~/zylos/components/ms-teams/config.json`
- Logs: `~/zylos/components/ms-teams/logs/`
- Conversations: `~/zylos/components/ms-teams/conversations.json`
- Delegated tokens: `~/zylos/components/ms-teams/delegated-tokens.json`
- DM pairing state: `~/zylos/components/ms-teams/dm-pairing.json`
- Allowlist resolution cache: `~/zylos/components/ms-teams/allowlist-resolution.json`
- Conversation activity cache: `~/zylos/components/ms-teams/conversation-activity.json`
- Seen DM users: `~/zylos/components/ms-teams/seen-dm-users.json`
- Reaction cache: `~/zylos/components/ms-teams/reaction-cache.json`
- Channel subscriptions: `~/zylos/components/ms-teams/channel-subscriptions.json`

## Credentials

Credentials are stored in component `config.json` (under `credentials` and `publicUrl`). Run `zylos configure ms-teams` to set them interactively, or edit `config.json` directly:

```json
{
  "credentials": {
    "appId": "your_app_id",
    "appPassword": "your_app_password",
    "tenantId": "your_tenant_id"
  },
  "publicUrl": "https://bot.example.com/ms-teams",
  "cloud": "public",
  "replyStyle": "thread",
  "dmPolicy": "owner",
  "groupPolicy": "allowlist",
  "debounceMs": 0,
  "teamsAppCatalogId": "",
  "voiceTranscription": "auto"
}
```

- `appId` and `appPassword` — Azure Bot Registration (required)
- `tenantId` — Azure AD tenant (optional, for single-tenant bots and Graph API)
- `publicUrl` — Canonical HTTPS URL including base path (optional, for OAuth redirects and Graph subscriptions; falls back to `x-forwarded-*` headers)
- `cloud` — Microsoft cloud endpoint set (`public`, `gcc`, `gccHigh`, `dod`, `china`)
- `replyStyle` — `thread` replies to the triggering activity where supported; `new` sends new top-level messages
- `debounceMs` — merges rapid inbound messages for the same conversation before dispatching to C4
- `teamsAppCatalogId` — Enables deterministic DM reaction mapping with delegated auth
- `voiceTranscription` / `whisperModel` — Controls optional voice transcription

> **Legacy fallback:** values from `~/zylos/.env` (`MSTEAMS_APP_ID`, `MSTEAMS_APP_PASSWORD`, `MSTEAMS_TENANT_ID`, `MSTEAMS_PUBLIC_URL`, `MSTEAMS_CLOUD`, `MSTEAMS_APP_CATALOG_ID`) are still read if not present in config.json.

## Owner

First user to send a private message becomes the owner.
Owner bypasses DM and group/channel access checks, except when `groupPolicy: disabled` — that setting is absolute and blocks all group messages for everyone, including the owner.

## Access Control

### Permission Flow

DM and group access are controlled by **independent** top-level policies.

**Private DM (dmPolicy):**
1. Owner? -> always allowed
2. `dmPolicy` = `open`? -> anyone can DM
3. `dmPolicy` = `owner`? -> only owner can DM
4. `dmPolicy` = `allowlist`? -> check `dmAllowFrom` list
5. `dmPolicy` = `pairing`? -> unknown users request owner approval
6. `dmPolicy` = `disabled`? -> reject all DMs with `dmDisabledMessage`

**Group/channel message (groupPolicy):**
1. `groupPolicy` = `disabled`? -> all group messages dropped
2. `groupPolicy` = `open`? -> respond to @mentions from any group
3. `groupPolicy` = `allowlist`? -> only configured groups; owner always passes

Per-group/channel options: `mode` (mention/smart), `allowFrom` (restrict senders), `replyStyle`, `historyLimit`, and channel `posts` overrides.

## Smart Mode

Groups and channels can operate in two modes:

- **mention** (default): Bot only responds to @mentions
- **smart**: Bot receives all messages; agent decides whether to respond

Channels in smart mode use Microsoft Graph API subscriptions (auto-renewed every 10 min) to receive messages without @mention.

Inbound messages can be debounced with `debounceMs` before dispatch to C4. If configured, a first-contact DM welcome message is sent once per user. Welcome cards use `promptStarters` and `welcomeCardTitle`.

## Group Context

Recent message history is included for group/channel replies. Context is built from in-memory history with Graph API fallback. Chat history is persisted to JSONL files for cold-start replay.

## Voice Messages

When `~/zylos/bin/transcribe` exists, audio attachments are transcribed and forwarded as `[Voice] <transcription>`.

## Service Management

```bash
pm2 status zylos-ms-teams
pm2 logs zylos-ms-teams
pm2 restart zylos-ms-teams
```

Run `node ~/zylos/.claude/skills/ms-teams/src/admin.js help` for all commands.

Run `node ~/zylos/.claude/skills/ms-teams/src/admin.js doctor` for credential, Graph, delegated auth, and cloud endpoint diagnostics.

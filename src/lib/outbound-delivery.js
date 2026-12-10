import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DATA_DIR } from './config.js';

const root = path.join(process.env.HOME, 'zylos');
const coreScript = name => import(pathToFileURL(path.join(
  root, '.claude/skills/comm-bridge/scripts', name,
)).href);
const STAGED_ROOT = '/zylos/data/.c4-outbound';
const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const IMAGE_TYPES = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'], ['.webp', 'image/webp'], ['.bmp', 'image/bmp'],
]);

const ENDPOINT_KEYS = new Set(['type', 'user', 'msg']);

export function parseEndpoint(endpoint) {
  const [conversationId, ...parts] = endpoint.split('|');
  const result = { conversationId };
  for (const part of parts) {
    const colon = part.indexOf(':');
    const key = part.slice(0, colon);
    if (colon > 0 && ENDPOINT_KEYS.has(key)) result[key] = part.slice(colon + 1);
  }
  return result;
}

export async function validateC4Delivery(packet) {
  if (packet?.channel !== 'ms-teams' || typeof packet.endpoint_id !== 'string' ||
      !packet.endpoint_id || !['string', 'number'].includes(typeof packet.c4_id)) return false;

  const [{ validateDeliveryPacket }, { default: Database }] = await Promise.all([
    coreScript('c4-content-schema.js'), coreScript('sqlite-driver.js'),
  ]);
  const db = new Database(path.join(root, 'comm-bridge/c4.db'), { readonly: true, fileMustExist: true });
  try {
    const row = db.prepare(`SELECT CAST(id AS TEXT) AS id, channel, endpoint_id, session_group, content
      FROM conversations WHERE id = ? AND direction = 'out'`).get(String(packet.c4_id));
    return validateDeliveryPacket(packet, row);
  } finally {
    db.close();
  }
}

async function openImage(source, name) {
  if (source.startsWith(STAGED_ROOT + '/')) {
    const [id, filename, extra] = source.slice(STAGED_ROOT.length + 1).split('/');
    if (!/^[a-f0-9]{32}$/.test(id) || filename !== name || extra !== undefined) {
      throw new Error('Invalid staged attachment path');
    }
    const stage = path.join(await fs.realpath(DATA_DIR), '.c4-outbound', id);
    const expected = path.join(stage, name);
    const { openAllowedFile } = await coreScript('allowed-path.js');
    const opened = await openAllowedFile(expected, [stage]);
    if (opened.path === expected && opened.stat.nlink === 1) return opened;
    await opened.handle.close();
    throw new Error('Staged attachment must be a regular, unlinked file in its staging directory');
  }

  const { mediaSourceRoots, openMediaSource } = await coreScript('c4-outbound-media.js');
  return openMediaSource(source, mediaSourceRoots(root));
}

export async function readNativeImages(attachments) {
  const contentTypes = attachments.map(({ kind, name }) => {
    if (kind !== 'image') throw new Error('Native Teams delivery currently supports images only. Document files require a Teams file upload integration.');
    const contentType = IMAGE_TYPES.get(path.extname(name).toLowerCase());
    if (!contentType) throw new Error('Unsupported Teams image extension');
    return contentType;
  });

  const images = [];
  let totalBytes = 0;
  for (const [index, { path: source, name }] of attachments.entries()) {
    const { handle, stat } = await openImage(source, name);
    try {
      const remaining = MAX_MEDIA_BYTES - totalBytes;
      if (stat.size > remaining) throw new Error('Teams image attachments exceed the 25 MiB total limit');
      // A writable source may grow after stat. Read at most the recorded size
      // plus one byte so a changed file cannot bypass the aggregate limit.
      const bytes = Buffer.alloc(stat.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== stat.size) throw new Error('Teams image changed while it was read');
      totalBytes += offset;
      const contentType = contentTypes[index];
      images.push({ name, contentType, contentUrl: `data:${contentType};base64,${bytes.subarray(0, offset).toString('base64')}` });
    } finally {
      await handle.close();
    }
  }
  return images;
}

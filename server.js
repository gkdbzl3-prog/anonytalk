// anonytalk — 로그인 없는 익명 단체 채팅 (실시간 SSE, 외부 의존성 0개)
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createReadStream, mkdirSync, mkdtempSync } from 'node:fs';
import { readFile, writeFile, unlink, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { openDb, tx } from './lib/db.js';
import { randomToken, sha256, safeEqual, RateLimiter } from './lib/security.js';
import { loadVapid, makeVapidKeys, sendPush, validSubscription } from './lib/push.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');

const MAX_LEN = 300;               // 메시지 최대 글자 수
const HISTORY = 100;               // 입장할 때 보여줄 최근 메시지 수
const KEEP = 1000;                 // 보관하는 메시지 수(오래된 것부터 지움)
const MAX_FILE = 15 * 1024 * 1024; // 첨부 한 개 최대 크기
const MAX_FILES = 10;              // 메시지 하나에 붙일 수 있는 첨부 수
const MAX_UPLOADING = 3;           // 동시에 받는 업로드 수(메모리 보호)
const PENDING_TTL = 60 * 60 * 1000; // 올리고 안 보낸 첨부는 1시간 뒤 정리
const MAX_WATCH = 50;              // 알림을 켤 때 한 번에 연결하는 내 메시지 수
const ATTACH_LABEL = '📎 첨부파일';
const STREAM = Symbol('stream');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg',
  '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8', '.png': 'image/png',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};
const SECURITY_HEADERS = {
  'Content-Security-Policy': [
    "default-src 'self'", "script-src 'self'", "style-src 'self'", "font-src 'self'",
    "img-src 'self' data: blob:", "connect-src 'self'",
    "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
  ].join('; '),
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const CONTROL = /[\u0000-\u0009\u000B-\u001F\u007F‪-‮⁦-⁩]/g;

function cleanBody(v, { allowEmpty = false } = {}) {
  if (v == null && allowEmpty) return '';
  if (typeof v !== 'string') throw new HttpError(400, '메시지 형식이 올바르지 않아요.');
  const s = v.normalize('NFC').replace(/\r\n?/g, '\n').replace(CONTROL, '').replace(/\n{3,}/g, '\n\n').trim();
  if (!s && !allowEmpty) throw new HttpError(400, '메시지를 입력해 주세요.');
  if ([...s].length > MAX_LEN) throw new HttpError(400, `메시지는 ${MAX_LEN}자까지 쓸 수 있어요.`);
  return s;
}
const validKey = (k) => typeof k === 'string' && /^[\w-]{20,64}$/.test(k);
const validFileId = (k) => typeof k === 'string' && /^[\w-]{22}$/.test(k);

function cleanFileName(raw) {
  let s = '';
  try { s = decodeURIComponent(String(raw || '')); } catch { s = ''; }
  s = s.normalize('NFC').replace(CONTROL, '').replace(/[\n/\\]/g, '_').trim();
  return [...s].slice(-120).join('') || '파일';
}

/** 실제 내용(앞부분 바이트)으로 사진 종류를 판단한다. 사진이 아니면 내려받기 전용 파일로 취급 */
function sniffType(b) {
  if (b.length >= 3 && b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'image/jpeg';
  if (b.length >= 8 && b.readUInt32BE(0) === 0x89504E47 && b.readUInt32BE(4) === 0x0D0A1A0A) return 'image/png';
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.toString('latin1', 0, 6))) return 'image/gif';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return 'application/octet-stream';
}

/** JPEG 에서 촬영 위치(GPS)·기기 정보가 담긴 메타데이터(EXIF/XMP, IPTC, 주석)를 떼어낸다. 형식이 이상하면 null */
function stripJpegMeta(b) {
  const out = [b.subarray(0, 2)];
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xFF) return null;
    const marker = b[i + 1];
    if (marker === 0xFF) { i += 1; continue; }
    if (marker === 0xDA) { out.push(b.subarray(i)); return Buffer.concat(out); } // 이미지 데이터 시작
    if (marker >= 0xD0 && marker <= 0xD8) { out.push(b.subarray(i, i + 2)); i += 2; continue; }
    const len = b.readUInt16BE(i + 2);
    if (len < 2 || i + 2 + len > b.length) return null;
    if (marker !== 0xE1 && marker !== 0xED && marker !== 0xFE) out.push(b.subarray(i, i + 2 + len));
    i += 2 + len;
  }
  return null;
}

export function createApp({
  dbFile = ':memory:', uploadDir, maxUploadBytes = 800 * 1024 * 1024, trustProxy = false, rateLimit = true,
  pushSubject = 'https://anonytalk.fly.dev', pushFetch = globalThis.fetch,
} = {}) {
  if (dbFile !== ':memory:') mkdirSync(path.dirname(path.resolve(dbFile)), { recursive: true });
  const db = openDb(dbFile);
  const rl = new RateLimiter();
  const UPLOADS = uploadDir
    || (dbFile === ':memory:' ? mkdtempSync(path.join(os.tmpdir(), 'anonytalk-')) : path.join(path.dirname(path.resolve(dbFile)), 'uploads'));
  mkdirSync(UPLOADS, { recursive: true });

  const COLS = 'm.id, m.body, m.reply_to, m.likes, m.created_at, r.body AS reply_body';
  const S = {
    insertMsg: db.prepare('INSERT INTO messages (body, reply_to, edit_hash, created_at) VALUES (?, ?, ?, ?)'),
    msg: db.prepare('SELECT * FROM messages WHERE id = ?'),
    full: db.prepare(`SELECT ${COLS} FROM messages m LEFT JOIN messages r ON r.id = m.reply_to WHERE m.id = ?`),
    recent: db.prepare(`SELECT * FROM (SELECT ${COLS} FROM messages m LEFT JOIN messages r ON r.id = m.reply_to
      ORDER BY m.id DESC LIMIT ${HISTORY}) ORDER BY id`),
    after: db.prepare(`SELECT ${COLS} FROM messages m LEFT JOIN messages r ON r.id = m.reply_to
      WHERE m.id > ? ORDER BY m.id LIMIT 500`),
    updateBody: db.prepare('UPDATE messages SET body = ? WHERE id = ?'),
    deleteMsg: db.prepare('DELETE FROM messages WHERE id = ?'),
    liked: db.prepare('SELECT message_id AS id FROM likes WHERE liker_hash = ?'),
    hasLike: db.prepare('SELECT 1 FROM likes WHERE message_id = ? AND liker_hash = ?'),
    addLike: db.prepare('INSERT INTO likes (message_id, liker_hash) VALUES (?, ?)'),
    removeLike: db.prepare('DELETE FROM likes WHERE message_id = ? AND liker_hash = ?'),
    bumpLikes: db.prepare('UPDATE messages SET likes = MAX(0, likes + ?) WHERE id = ?'),
    likeCount: db.prepare('SELECT likes FROM messages WHERE id = ?'),
    cutoff: db.prepare(`SELECT id FROM messages ORDER BY id DESC LIMIT 1 OFFSET ${KEEP - 1}`),
    filesBefore: db.prepare('SELECT id FROM files WHERE message_id < ?'),
    pruneBefore: db.prepare('DELETE FROM messages WHERE id < ?'),
    // 첨부
    insertFile: db.prepare('INSERT INTO files (id, name, type, size, created_at) VALUES (?, ?, ?, ?, ?)'),
    attachFile: db.prepare('UPDATE files SET message_id = ? WHERE id = ? AND message_id IS NULL'),
    sentFile: db.prepare('SELECT * FROM files WHERE id = ? AND message_id IS NOT NULL'),
    filesFrom: db.prepare('SELECT * FROM files WHERE message_id >= ? ORDER BY rowid'),
    filesOf: db.prepare('SELECT id FROM files WHERE message_id = ?'),
    stalePending: db.prepare('SELECT id FROM files WHERE message_id IS NULL AND created_at < ?'),
    oldestSent: db.prepare('SELECT id, size FROM files WHERE message_id IS NOT NULL ORDER BY message_id, rowid LIMIT 20'),
    deleteFile: db.prepare('DELETE FROM files WHERE id = ?'),
    totalSize: db.prepare('SELECT COALESCE(SUM(size), 0) AS n FROM files'),
    // 웹 푸시
    getSetting: db.prepare('SELECT value FROM settings WHERE key = ?'),
    setSetting: db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)'),
    upsertSub: db.prepare(`INSERT INTO push_subs (endpoint, p256dh, auth) VALUES (?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth RETURNING id`),
    watch: db.prepare('INSERT OR IGNORE INTO push_watch (message_id, sub_id) VALUES (?, ?)'),
    watchers: db.prepare('SELECT s.* FROM push_watch w JOIN push_subs s ON s.id = w.sub_id WHERE w.message_id = ?'),
    deleteSub: db.prepare('DELETE FROM push_subs WHERE id = ?'),
    orphanSubs: db.prepare('DELETE FROM push_subs WHERE id NOT IN (SELECT sub_id FROM push_watch)'),
  };

  const filePath = (id) => path.join(UPLOADS, id);
  const removeFiles = (ids) => { for (const id of ids) unlink(filePath(id)).catch(() => {}); };
  const dropFiles = (rows) => { for (const r of rows) S.deleteFile.run(r.id); removeFiles(rows.map((r) => r.id)); };

  // 올리고 안 보낸 첨부, 연결된 메시지가 다 지워진 알림 주소 정리
  const sweeper = setInterval(() => {
    dropFiles(S.stalePending.all(Date.now() - PENDING_TTL));
    S.orphanSubs.run();
  }, 10 * 60 * 1000);
  sweeper.unref();

  /* ---- 실시간 연결(SSE) ---- */
  const listeners = new Set(); // 지금 대화방에 접속 중인 연결
  const connsByIp = new Map();
  const fileJson = (f) => ({ id: f.id, name: f.name, size: f.size, image: f.type.startsWith('image/'), url: `/uploads/${f.id}` });
  const msgJson = (m, files = []) => ({
    id: m.id, body: m.body, at: m.created_at, likes: m.likes, files,
    // 원문이 삭제됐으면 body 가 null
    reply: m.reply_to ? { id: m.reply_to, body: m.reply_body ?? null } : null,
  });
  /** 메시지 목록에 각자의 첨부를 붙여서 돌려준다 */
  const withFiles = (rows) => {
    if (!rows.length) return [];
    const by = new Map();
    for (const f of S.filesFrom.all(rows[0].id)) {
      if (!by.has(f.message_id)) by.set(f.message_id, []);
      by.get(f.message_id).push(fileJson(f));
    }
    return rows.map((m) => msgJson(m, by.get(m.id) || []));
  };
  const write = (res, event, data, id) => res.write(`${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const broadcast = (event, data, id) => {
    for (const res of listeners) write(res, event, data, id);
  };
  const heartbeat = setInterval(() => {
    for (const res of listeners) res.write(': ping\n\n');
  }, 25_000);
  heartbeat.unref();

  const clientIp = (req) => {
    if (trustProxy) {
      const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      if (xff) return xff;
    }
    return req.socket.remoteAddress || 'unknown';
  };
  const limit = (key, n, ms, msg = '너무 빨라요! 잠깐만 쉬었다가 해 주세요.') => {
    if (rateLimit && !rl.take(key, n, ms)) throw new HttpError(429, msg);
  };
  const getMsg = (mid) => {
    const m = S.msg.get(Number.parseInt(mid, 10) || 0);
    if (!m) throw new HttpError(404, '이미 삭제된 메시지예요.');
    return m;
  };
  /** 수정·삭제는 그 메시지를 보낸 브라우저(수정 키를 가진 쪽)만 */
  const requireAuthor = (req, m) => {
    if (!isAuthor(m, req.headers['x-edit-token'])) {
      throw new HttpError(403, '내가 보낸 메시지만 수정·삭제할 수 있어요.');
    }
  };
  const likerHash = (req) => {
    const key = req.headers['x-device-key'];
    return validKey(key) ? sha256(`like:${key}`) : null;
  };
  const fileIdsFrom = (v) => {
    if (v == null) return [];
    if (!Array.isArray(v) || v.length > MAX_FILES || !v.every(validFileId)) {
      throw new HttpError(400, `사진·파일은 한 번에 ${MAX_FILES}개까지 보낼 수 있어요.`);
    }
    if (new Set(v).size !== v.length) throw new HttpError(400, '같은 파일이 두 번 들어 있어요.');
    return v;
  };
  const prune = () => {
    const c = S.cutoff.get();
    if (!c) return;
    const gone = S.filesBefore.all(c.id).map((r) => r.id);
    S.pruneBefore.run(c.id);
    removeFiles(gone);
  };

  /* ---- 웹 푸시 ---- */
  // 서명 키는 처음 켤 때 한 번 만들어 저장해 둔다(바뀌면 이미 켠 알림이 끊기므로)
  let vapidJwk = S.getSetting.get('vapid')?.value;
  if (!vapidJwk) { vapidJwk = JSON.stringify(makeVapidKeys()); S.setSetting.run('vapid', vapidJwk); }
  const vapid = loadVapid(JSON.parse(vapidJwk));
  const isAuthor = (m, token) => validKey(token) && Boolean(m.edit_hash) && safeEqual(sha256(token), m.edit_hash);
  /** 원래 메시지를 보낸 기기에 알림을 보낸다 */
  const notifyAuthor = (targetId, payload, senderEndpoint) => {
    const subs = S.watchers.all(targetId).filter((s) => s.endpoint !== senderEndpoint);
    for (const s of subs) {
      sendPush(s, payload, vapid, { subject: pushSubject, fetchImpl: pushFetch })
        .then((status) => {
          if (status === 404 || status === 410) S.deleteSub.run(s.id); // 알림을 끄거나 앱을 지운 기기
          else if (status >= 400) console.warn(`웹 푸시 실패: ${status}`);
        })
        .catch(() => { /* 푸시 서버 장애·종료 중에도 채팅은 계속된다 */ });
    }
  };

  /* ---- API ---- */
  const routes = [];
  const on = (method, pattern, fn, { raw = false } = {}) => {
    const keys = [];
    const re = new RegExp(`^${pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; })}$`);
    routes.push({ method, re, keys, fn, raw });
  };

  on('GET', '/api/messages', (req) => {
    const lh = likerHash(req);
    return {
      messages: withFiles(S.recent.all()),
      liked: lh ? S.liked.all(lh).map((r) => r.id) : [],
    };
  });

  // 사진·파일 올리기: 본문은 파일 그대로, 이름은 X-File-Name 헤더(URL 인코딩).
  // 돌려준 id 를 메시지 보낼 때 files 에 넣으면 붙는다.
  let uploading = 0;
  on('POST', '/api/uploads', async (req) => {
    if (req.headers['x-file-name'] === undefined) throw new HttpError(400, '파일 이름이 없어요.');
    if (Number(req.headers['content-length']) > MAX_FILE) throw new HttpError(413, '파일은 15MB까지 올릴 수 있어요.');
    limit(`up:${clientIp(req)}`, 30, 60_000, '파일을 너무 많이 올렸어요. 잠깐만 쉬었다가 해 주세요.');
    if (uploading >= MAX_UPLOADING) throw new HttpError(503, '다른 사람이 올리는 중이에요. 잠시 후 다시 해 주세요.');
    uploading += 1;
    try {
      let buf = await readRaw(req, MAX_FILE);
      if (!buf.length) throw new HttpError(400, '빈 파일이에요.');
      let type = sniffType(buf);
      if (type === 'image/jpeg') {
        const clean = stripJpegMeta(buf);
        if (clean) buf = clean; else type = 'application/octet-stream';
      }
      // 저장 공간이 모자라면 가장 오래된 첨부부터 지운다
      let total = S.totalSize.get().n;
      while (total + buf.length > maxUploadBytes) {
        const old = S.oldestSent.all();
        if (!old.length) throw new HttpError(507, '저장 공간이 가득 찼어요.');
        for (const f of old) { if (total + buf.length <= maxUploadBytes) break; dropFiles([f]); total -= f.size; }
      }
      const id = randomToken(16);
      await writeFile(filePath(id), buf);
      const name = cleanFileName(req.headers['x-file-name']);
      S.insertFile.run(id, name, type, buf.length, Date.now());
      return { file: { id, name, size: buf.length, image: type.startsWith('image/') } };
    } finally {
      uploading -= 1;
    }
  }, { raw: true });

  on('POST', '/api/messages', (req, res, { body }) => {
    const fileIds = fileIdsFrom(body.files);
    const text = cleanBody(body.body, { allowEmpty: fileIds.length > 0 });
    let replyTo = null;
    if (body.replyTo != null) replyTo = getMsg(body.replyTo).id;
    // 알림을 켠 기기면 이 메시지에 답장이나 하트가 달릴 때 알릴 주소
    const push = validSubscription(body.push);
    limit(`msg:${clientIp(req)}`, 30, 10_000);
    const token = randomToken(24);
    const id = tx(db, () => {
      const mid = Number(S.insertMsg.run(text, replyTo, sha256(token), Date.now()).lastInsertRowid);
      for (const fid of fileIds) {
        if (S.attachFile.run(mid, fid).changes !== 1) throw new HttpError(400, '첨부가 만료됐어요. 다시 올려 주세요.');
      }
      if (push) S.watch.run(mid, S.upsertSub.get(push.endpoint, push.p256dh, push.auth).id);
      return mid;
    });
    if (id % 100 === 0) prune();
    const msg = withFiles([S.full.get(id)])[0];
    broadcast('msg', msg, id);
    if (replyTo) {
      notifyAuthor(replyTo, { title: '내 말에 답장이 왔어요', body: msg.body || ATTACH_LABEL, id: msg.id }, push?.endpoint);
    }
    return { message: msg, token };
  });

  // 알림 켜기: 서명 키를 주고, 이 기기에서 보낸 메시지들(수정 키로 확인)에 알림 주소를 잇는다
  on('GET', '/api/push/key', () => ({ key: vapid.publicKey }));
  on('POST', '/api/push/watch', (req, res, { body }) => {
    const push = validSubscription(body.push);
    if (!push) throw new HttpError(400, '이 브라우저에서는 알림을 받을 수 없어요.');
    const items = body.items;
    if (!Array.isArray(items) || items.length > MAX_WATCH) throw new HttpError(400, '형식이 올바르지 않아요.');
    limit(`push:${clientIp(req)}`, 20, 60_000);
    let watched = 0;
    tx(db, () => {
      let sid = null;
      for (const it of items) {
        const m = S.msg.get(Number.parseInt(it?.id, 10) || 0);
        if (!m || !isAuthor(m, it?.token)) continue;
        sid ??= S.upsertSub.get(push.endpoint, push.p256dh, push.auth).id;
        S.watch.run(m.id, sid);
        watched += 1;
      }
    });
    return { ok: true, watched };
  });

  on('PATCH', '/api/messages/:mid', (req, res, { params, body }) => {
    const m = getMsg(params.mid);
    requireAuthor(req, m);
    const text = cleanBody(body.body, { allowEmpty: S.filesOf.all(m.id).length > 0 });
    limit(`msg:${clientIp(req)}`, 30, 10_000);
    S.updateBody.run(text, m.id);
    broadcast('edit', { id: m.id, body: text });
    return { ok: true, body: text };
  });

  on('DELETE', '/api/messages/:mid', (req, res, { params }) => {
    const m = getMsg(params.mid);
    requireAuthor(req, m);
    const gone = S.filesOf.all(m.id).map((r) => r.id);
    S.deleteMsg.run(m.id);
    removeFiles(gone);
    broadcast('delete', { id: m.id });
    return { ok: true };
  });

  // 좋아요 누르기/취소 (같은 브라우저는 한 번만)
  on('POST', '/api/messages/:mid/like', (req, res, { params }) => {
    const m = getMsg(params.mid);
    const lh = likerHash(req);
    if (!lh) throw new HttpError(400, '새로고침 후 다시 눌러 주세요.');
    limit(`like:${clientIp(req)}`, 60, 10_000);
    const liked = tx(db, () => {
      if (S.hasLike.get(m.id, lh)) { S.removeLike.run(m.id, lh); S.bumpLikes.run(-1, m.id); return false; }
      S.addLike.run(m.id, lh); S.bumpLikes.run(1, m.id); return true;
    });
    const { likes } = S.likeCount.get(m.id);
    broadcast('like', { id: m.id, likes });
    if (liked && !isAuthor(m, req.headers['x-edit-token'])) {
      notifyAuthor(m.id, { type: 'like', title: '내 말에 하트가 달렸어요', body: m.body || ATTACH_LABEL, id: m.id });
    }
    return { liked, likes };
  });

  // 새 메시지·수정·삭제·좋아요를 실시간으로 밀어준다. 끊겼다 다시 붙으면 놓친 메시지부터 다시 보낸다.
  on('GET', '/api/stream', (req, res, { url }) => {
    const ip = clientIp(req);
    if ((connsByIp.get(ip) || 0) >= 50) throw new HttpError(429, '연결이 너무 많아요.');
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    // 이어받을 위치가 주어졌으면(0 포함: 빈 방에서 들어온 경우) 그 뒤 메시지부터 다시 보낸다.
    // 0 을 "없음"으로 치면 목록을 받은 순간과 연결 순간 사이에 올라온 메시지를 놓친다.
    const cursor = req.headers['last-event-id'] ?? url.searchParams.get('after');
    if (cursor != null) {
      const after = Math.max(0, Number.parseInt(cursor, 10) || 0);
      for (const m of withFiles(S.after.all(after))) write(res, 'msg', m, m.id);
    }
    listeners.add(res);
    connsByIp.set(ip, (connsByIp.get(ip) || 0) + 1);
    req.on('close', () => {
      listeners.delete(res);
      const n = (connsByIp.get(ip) || 1) - 1;
      if (n > 0) connsByIp.set(ip, n); else connsByIp.delete(ip);
    });
    return STREAM;
  });

  /* ---- 첨부 내려주기 ---- */
  async function serveUpload(req, res, id) {
    const f = validFileId(id) ? S.sentFile.get(id) : null;
    if (!f) throw new HttpError(404, 'Not found');
    let size;
    try { size = (await stat(filePath(id))).size; } catch { throw new HttpError(404, 'Not found'); }
    const image = f.type.startsWith('image/');
    res.writeHead(200, {
      'Content-Type': f.type,
      'Content-Length': size,
      'Cache-Control': 'public, max-age=31536000, immutable',
      // 사진은 화면에 바로, 나머지는 무조건 내려받기. 어떤 파일이든 이 주소에서 스크립트는 못 돈다.
      'Content-Disposition': `${image ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      'Content-Security-Policy': "default-src 'none'; sandbox",
    });
    if (req.method === 'HEAD') { res.end(); return; }
    createReadStream(filePath(id)).on('error', () => res.destroy()).pipe(res);
  }

  /* ---- 정적 파일 (ETag 로 바뀐 것만 다시 받게) ---- */
  const etags = new Map();
  async function serveStatic(req, res, pathname) {
    let decoded;
    try { decoded = decodeURIComponent(pathname === '/' ? '/index.html' : pathname); } catch { throw new HttpError(404, 'Not found'); }
    let file = path.normalize(path.join(PUBLIC, decoded));
    if (!file.startsWith(PUBLIC + path.sep)) throw new HttpError(404, 'Not found');
    let ext = path.extname(file);
    if (!ext) { file = path.join(PUBLIC, 'index.html'); ext = '.html'; }
    if (!MIME[ext]) throw new HttpError(404, 'Not found');
    let buf;
    let mtime;
    try { [buf, mtime] = await Promise.all([readFile(file), stat(file).then((s) => s.mtimeMs)]); } catch { throw new HttpError(404, 'Not found'); }
    let tag = etags.get(file);
    if (!tag || tag.mtime !== mtime) {
      tag = { mtime, value: `"${createHash('sha1').update(buf).digest('base64url')}"` };
      etags.set(file, tag);
    }
    const headers = { 'Content-Type': MIME[ext], 'Cache-Control': 'no-cache', ETag: tag.value };
    if (req.headers['if-none-match'] === tag.value) { res.writeHead(304, headers); res.end(); return; }
    res.writeHead(200, { ...headers, 'Content-Length': buf.length });
    res.end(req.method === 'HEAD' ? undefined : buf);
  }

  // 본문 읽기. 실시간 스트림 때문에 서버 전체 요청 시간 제한을 꺼 뒀으니(requestTimeout 0),
  // 여기서 직접 끊는다: 20초 동안 한 바이트도 안 오거나 전체가 3분을 넘기면 중단
  // (안 그러면 아주 느리게 보내는 요청 몇 개가 업로드 자리를 영영 차지할 수 있다)
  function readRaw(req, max, { idleMs = 20_000, totalMs = 180_000 } = {}) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      const deadline = Date.now() + totalMs;
      let timer;
      const fail = (err) => { clearTimeout(timer); reject(err); req.destroy(); };
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => fail(new HttpError(408, '올리는 데 너무 오래 걸려요. 다시 해 주세요.')),
          Math.max(0, Math.min(idleMs, deadline - Date.now())));
      };
      arm();
      req.on('data', (c) => {
        size += c.length;
        if (size > max) { fail(new HttpError(413, '파일은 15MB까지 올릴 수 있어요.')); return; }
        chunks.push(c);
        arm();
      });
      req.on('end', () => { clearTimeout(timer); resolve(Buffer.concat(chunks)); });
      req.on('error', (err) => { clearTimeout(timer); reject(err); });
      req.on('close', () => clearTimeout(timer));
    });
  }

  async function readJson(req) {
    if (!String(req.headers['content-type'] || '').startsWith('application/json')) throw new HttpError(415, 'JSON 으로 보내 주세요.');
    const buf = await readRaw(req, 8 * 1024).catch((e) => { throw e.status === 413 ? new HttpError(413, '내용이 너무 길어요.') : e; });
    if (!buf.length) return {};
    try {
      const v = JSON.parse(buf.toString('utf8'));
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch { throw new HttpError(400, 'JSON 형식이 올바르지 않아요.'); }
  }

  async function handler(req, res) {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { res.writeHead(400).end(); return; }
    const isApi = url.pathname.startsWith('/api/');
    let route;
    try {
      if (!isApi) {
        if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
        if (url.pathname.startsWith('/uploads/')) await serveUpload(req, res, url.pathname.slice(9));
        else await serveStatic(req, res, url.pathname);
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      route = routes.find((r) => r.method === req.method && r.re.test(url.pathname));
      if (!route) {
        const exists = routes.some((r) => r.re.test(url.pathname));
        throw new HttpError(exists ? 405 : 404, exists ? '허용되지 않는 요청이에요.' : '없는 주소예요.');
      }
      let body = {};
      if (req.method !== 'GET') {
        // 다른 사이트에서 보낸 요청 차단 + JSON 만 받음(업로드는 전용 헤더 필수라 다른 사이트에선 못 보냄)
        const origin = req.headers.origin;
        if (origin) {
          const host = (trustProxy && req.headers['x-forwarded-host']) || req.headers.host;
          let ok = false;
          try { ok = new URL(origin).host === host; } catch { ok = false; }
          if (!ok) throw new HttpError(403, '허용되지 않은 출처예요.');
        }
        if (!route.raw) body = await readJson(req);
      }
      const m = url.pathname.match(route.re);
      const params = Object.fromEntries(route.keys.map((k, i) => {
        try { return [k, decodeURIComponent(m[i + 1])]; } catch { return [k, '']; }
      }));
      const out = await route.fn(req, res, { params, body, url });
      if (out === STREAM) return;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(out));
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      if (res.headersSent) { res.end(); return; }
      // 업로드를 중간에 거절하면 남은 본문을 받지 않도록 연결을 닫는다
      if (status === 413 || route?.raw) res.setHeader('Connection', 'close');
      res.writeHead(status, { 'Content-Type': isApi ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8' });
      if (isApi) res.end(JSON.stringify({ error: status === 500 ? '서버에 문제가 생겼어요.' : err.message }));
      else res.end(status === 404 ? 'Not found' : 'Error');
    }
  }

  function close() {
    clearInterval(heartbeat); clearInterval(sweeper); clearInterval(rl.timer);
    for (const r of listeners) r.end();
    db.close();
  }
  return { handler, close, uploadDir: UPLOADS };
}

/* ---------- 직접 실행 ---------- */
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 3000;
  const app = createApp({
    dbFile: process.env.DB_FILE || path.join(ROOT, 'data.sqlite'),
    uploadDir: process.env.UPLOAD_DIR || undefined,
    maxUploadBytes: (Number(process.env.UPLOAD_MAX_MB) || 800) * 1024 * 1024,
    trustProxy: process.env.TRUST_PROXY === '1',
    pushSubject: process.env.PUSH_SUBJECT || undefined,
  });
  const server = http.createServer(app.handler);
  server.headersTimeout = 15_000;
  server.requestTimeout = 0; // 실시간 스트림은 오래 열려 있으므로
  server.listen(port, () => console.log(`anonytalk 익명 단톡 서버 → http://localhost:${port}`));
  const stop = () => { app.close(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref(); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

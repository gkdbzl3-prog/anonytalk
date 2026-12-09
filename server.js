// Ask me — 로그인 없는 익명 단체 채팅 (실시간 SSE, 외부 의존성 0개)
import http from 'node:http';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { openDb, tx } from './lib/db.js';
import { randomToken, sha256, safeEqual, RateLimiter } from './lib/security.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');

const MAX_LEN = 300;      // 메시지 최대 글자 수
const HISTORY = 100;      // 입장할 때 보여줄 최근 메시지 수
const KEEP = 1000;        // 보관하는 메시지 수(오래된 것부터 지움)
const STREAM = Symbol('stream');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg',
};
const SECURITY_HEADERS = {
  'Content-Security-Policy': [
    "default-src 'self'", "script-src 'self'", "style-src 'self' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com", "img-src 'self' data:", "connect-src 'self'",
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

function cleanBody(v) {
  if (typeof v !== 'string') throw new HttpError(400, '메시지 형식이 올바르지 않아요.');
  const s = v.normalize('NFC').replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F‪-‮⁦-⁩]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!s) throw new HttpError(400, '메시지를 입력해 주세요.');
  if ([...s].length > MAX_LEN) throw new HttpError(400, `메시지는 ${MAX_LEN}자까지 쓸 수 있어요.`);
  return s;
}
const validKey = (k) => typeof k === 'string' && /^[\w-]{20,64}$/.test(k);

export function createApp({ dbFile = ':memory:', trustProxy = false, rateLimit = true } = {}) {
  const db = openDb(dbFile);
  const rl = new RateLimiter();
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
    prune: db.prepare(`DELETE FROM messages WHERE id < (
      SELECT id FROM messages ORDER BY id DESC LIMIT 1 OFFSET ${KEEP - 1})`),
  };

  /* ---- 실시간 연결(SSE) ---- */
  const listeners = new Set(); // 지금 대화방에 접속 중인 연결
  const connsByIp = new Map();
  const msgJson = (m) => ({
    id: m.id, body: m.body, at: m.created_at, likes: m.likes,
    // 원문이 삭제됐으면 body 가 null
    reply: m.reply_to ? { id: m.reply_to, body: m.reply_body ?? null } : null,
  });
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
    const token = req.headers['x-edit-token'];
    if (!validKey(token) || !m.edit_hash || !safeEqual(sha256(token), m.edit_hash)) {
      throw new HttpError(403, '내가 보낸 메시지만 수정·삭제할 수 있어요.');
    }
  };
  const likerHash = (req) => {
    const key = req.headers['x-device-key'];
    return validKey(key) ? sha256(`like:${key}`) : null;
  };

  /* ---- API ---- */
  const routes = [];
  const on = (method, pattern, fn) => {
    const keys = [];
    const re = new RegExp(`^${pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; })}$`);
    routes.push({ method, re, keys, fn });
  };

  on('GET', '/api/messages', (req) => {
    const lh = likerHash(req);
    return {
      messages: S.recent.all().map(msgJson),
      liked: lh ? S.liked.all(lh).map((r) => r.id) : [],
    };
  });

  on('POST', '/api/messages', (req, res, { body }) => {
    const text = cleanBody(body.body);
    let replyTo = null;
    if (body.replyTo != null) replyTo = getMsg(body.replyTo).id;
    limit(`msg:${clientIp(req)}`, 30, 10_000);
    const token = randomToken(24);
    const id = Number(S.insertMsg.run(text, replyTo, sha256(token), Date.now()).lastInsertRowid);
    if (id % 100 === 0) S.prune.run();
    const msg = msgJson(S.full.get(id));
    broadcast('msg', msg, id);
    return { message: msg, token };
  });

  on('PATCH', '/api/messages/:mid', (req, res, { params, body }) => {
    const m = getMsg(params.mid);
    requireAuthor(req, m);
    const text = cleanBody(body.body);
    limit(`msg:${clientIp(req)}`, 30, 10_000);
    S.updateBody.run(text, m.id);
    broadcast('edit', { id: m.id, body: text });
    return { ok: true, body: text };
  });

  on('DELETE', '/api/messages/:mid', (req, res, { params }) => {
    const m = getMsg(params.mid);
    requireAuthor(req, m);
    S.deleteMsg.run(m.id);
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
    const after = Number.parseInt(req.headers['last-event-id'] || url.searchParams.get('after') || '0', 10) || 0;
    if (after) for (const m of S.after.all(after)) write(res, 'msg', msgJson(m), m.id);
    listeners.add(res);
    connsByIp.set(ip, (connsByIp.get(ip) || 0) + 1);
    req.on('close', () => {
      listeners.delete(res);
      const n = (connsByIp.get(ip) || 1) - 1;
      if (n > 0) connsByIp.set(ip, n); else connsByIp.delete(ip);
    });
    return STREAM;
  });

  /* ---- 정적 파일 ---- */
  async function serveStatic(req, res, pathname) {
    let decoded;
    try { decoded = decodeURIComponent(pathname === '/' ? '/index.html' : pathname); } catch { throw new HttpError(404, 'Not found'); }
    let file = path.normalize(path.join(PUBLIC, decoded));
    if (!file.startsWith(PUBLIC + path.sep)) throw new HttpError(404, 'Not found');
    let ext = path.extname(file);
    if (!ext) { file = path.join(PUBLIC, 'index.html'); ext = '.html'; }
    if (!MIME[ext]) throw new HttpError(404, 'Not found');
    let buf;
    try { buf = await readFile(file); } catch { throw new HttpError(404, 'Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[ext], 'Cache-Control': 'no-cache', 'Content-Length': buf.length });
    res.end(req.method === 'HEAD' ? undefined : buf);
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
        reject(new HttpError(415, 'JSON 으로 보내 주세요.'));
        return;
      }
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > 8 * 1024) { reject(new HttpError(413, '내용이 너무 길어요.')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try {
          const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve(v && typeof v === 'object' && !Array.isArray(v) ? v : {});
        } catch { reject(new HttpError(400, 'JSON 형식이 올바르지 않아요.')); }
      });
      req.on('error', reject);
    });
  }

  async function handler(req, res) {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { res.writeHead(400).end(); return; }
    const isApi = url.pathname.startsWith('/api/');
    try {
      if (!isApi) {
        if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
        await serveStatic(req, res, url.pathname);
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      const route = routes.find((r) => r.method === req.method && r.re.test(url.pathname));
      if (!route) {
        const exists = routes.some((r) => r.re.test(url.pathname));
        throw new HttpError(exists ? 405 : 404, exists ? '허용되지 않는 요청이에요.' : '없는 주소예요.');
      }
      let body = {};
      if (req.method !== 'GET') {
        // 다른 사이트에서 보낸 요청 차단 + JSON 만 받음
        const origin = req.headers.origin;
        if (origin) {
          const host = (trustProxy && req.headers['x-forwarded-host']) || req.headers.host;
          let ok = false;
          try { ok = new URL(origin).host === host; } catch { ok = false; }
          if (!ok) throw new HttpError(403, '허용되지 않은 출처예요.');
        }
        body = await readJson(req);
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
      res.writeHead(status, { 'Content-Type': isApi ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8' });
      if (isApi) res.end(JSON.stringify({ error: status === 500 ? '서버에 문제가 생겼어요.' : err.message }));
      else res.end(status === 404 ? 'Not found' : 'Error');
    }
  }

  function close() {
    clearInterval(heartbeat); clearInterval(rl.timer);
    for (const r of listeners) r.end();
    db.close();
  }
  return { handler, close };
}

/* ---------- 직접 실행 ---------- */
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 3000;
  const app = createApp({
    dbFile: process.env.DB_FILE || path.join(ROOT, 'data.sqlite'),
    trustProxy: process.env.TRUST_PROXY === '1',
  });
  const server = http.createServer(app.handler);
  server.headersTimeout = 15_000;
  server.requestTimeout = 0; // 실시간 스트림은 오래 열려 있으므로
  server.listen(port, () => console.log(`Ask me 익명 단톡 서버 → http://localhost:${port}`));
  const stop = () => { app.close(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref(); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

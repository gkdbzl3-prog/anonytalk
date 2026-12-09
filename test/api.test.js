// 통합 테스트: npm test  (대화방은 하나뿐이라 테스트마다 빈 서버를 새로 띄운다)
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../server.js';
import { openDb } from '../lib/db.js';

let app; let server; let base;

async function start(opts) {
  app = createApp({ dbFile: ':memory:', rateLimit: false, ...opts });
  server = http.createServer(app.handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
}
function stop() {
  app.close(); server.close();
  rmSync(app.uploadDir, { recursive: true, force: true }); // 테스트용 임시 첨부 폴더
}
beforeEach(() => start());
afterEach(() => stop());

async function call(path, { method = 'GET', body, headers = {} } = {}) {
  const h = { ...headers };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text, headers: res.headers };
}
const send = (body, extra = {}) => call('/api/messages', { method: 'POST', body: { body, ...extra } });

/** SSE 스트림에서 이벤트 n개를 받을 때까지 기다린다 */
function listen(n, after = 0, events = ['msg']) {
  const ctrl = new AbortController();
  const got = [];
  return (async () => {
    const res = await fetch(`${base}/api/stream?after=${after}`, { signal: ctrl.signal });
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const data = block.split('\n').find((l) => l.startsWith('data: '));
        const ev = (block.split('\n').find((l) => l.startsWith('event: ')) || '').slice(7);
        if (events.includes(ev) && data) got.push({ ev, ...JSON.parse(data.slice(6)) });
        if (got.length >= n) { ctrl.abort(); return got; }
      }
    }
    return got;
  })().catch((e) => { if (e.name === 'AbortError') return got; throw e; });
}
const tick = () => new Promise((r) => setTimeout(r, 100));

test('들어오자마자 대화가 보이고, 보낸 메시지가 모두에게 실시간 전달', async () => {
  assert.deepEqual((await call('/api/messages')).json, { messages: [], liked: [] });

  const incoming = listen(2);
  await tick();
  const a = await send('아무 말 1');
  const b = await send('<script>alert(1)</script>');
  assert.equal(a.status, 200);
  const got = await incoming;
  assert.deepEqual(got.map((m) => m.body), ['아무 말 1', '<script>alert(1)</script>']);
  assert.equal(got[0].id, a.json.message.id);
  assert.equal(got[1].id, b.json.message.id);

  // 익명: 응답에 보낸 사람 정보가 전혀 없다
  const hist = await call('/api/messages');
  assert.equal(hist.json.messages.length, 2);
  assert.deepEqual(Object.keys(hist.json.messages[0]).sort(), ['at', 'body', 'files', 'id', 'likes', 'reply']);
  assert.ok(!hist.text.includes('edit_hash') && !hist.text.includes(a.json.token));

  // 어떤 주소로 들어와도 같은 대화 화면(index.html)
  for (const p of ['/', '/아무거나', '/r/abc']) {
    const page = await call(encodeURI(p));
    assert.equal(page.status, 200, p);
    assert.match(page.text, /<main id="app">/, p);
  }
});

test('끊겼다 다시 붙으면 놓친 메시지를 받는다', async () => {
  const first = (await send('1')).json.message.id;
  await send('2');
  await send('3');
  const got = await listen(2, first);
  assert.deepEqual(got.map((m) => m.body), ['2', '3']);
});

test('빈 방에서 들어와도(after=0) 연결 직전에 올라온 메시지를 받는다', async () => {
  await send('목록 받은 직후에 올라온 말');
  const got = await listen(1, 0);
  assert.deepEqual(got.map((m) => m.body), ['목록 받은 직후에 올라온 말']);
});

test('지운 메시지 번호는 다시 쓰지 않는다', async () => {
  const a = await send('a');
  const b = await send('b');
  await call(`/api/messages/${b.json.message.id}`, { method: 'DELETE', body: {}, headers: { 'X-Edit-Token': b.json.token } });
  const c = await send('c');
  assert.ok(c.json.message.id > b.json.message.id, `${c.json.message.id} 는 ${b.json.message.id} 보다 커야 함`);
  assert.ok(b.json.message.id > a.json.message.id);
});

test('예전 저장 파일(번호 재사용 테이블)은 내용·좋아요·첨부를 그대로 옮긴다', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'anonytalk-mig-'));
  try {
    const file = path.join(dir, 'old.sqlite');
    const old = new DatabaseSync(file);
    old.exec(`PRAGMA foreign_keys = ON;
      CREATE TABLE messages (id INTEGER PRIMARY KEY, body TEXT NOT NULL, reply_to INTEGER,
        edit_hash TEXT NOT NULL DEFAULT '', likes INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
      CREATE TABLE likes (message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        liker_hash TEXT NOT NULL, PRIMARY KEY (message_id, liker_hash));
      CREATE TABLE files (id TEXT PRIMARY KEY, message_id INTEGER REFERENCES messages(id) ON DELETE CASCADE,
        name TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, created_at INTEGER NOT NULL);
      INSERT INTO messages VALUES (1, '하나', NULL, 'h1', 0, 1), (2, '둘', 1, 'h2', 1, 2);
      INSERT INTO likes VALUES (2, 'x');
      INSERT INTO files VALUES ('f', 2, 'a.png', 'image/png', 3, 2);`);
    old.close();

    const db = openDb(file);
    assert.match(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'messages'").get().sql, /AUTOINCREMENT/);
    assert.deepEqual(db.prepare('SELECT id, body, reply_to, edit_hash, likes FROM messages ORDER BY id').all().map((r) => ({ ...r })),
      [{ id: 1, body: '하나', reply_to: null, edit_hash: 'h1', likes: 0 }, { id: 2, body: '둘', reply_to: 1, edit_hash: 'h2', likes: 1 }]);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM likes').get().n, 1);
    assert.equal(db.prepare('SELECT message_id FROM files').get().message_id, 2);
    // 지운 번호를 다시 안 쓰고, 지우면 좋아요·첨부도 같이 지워진다(외래 키가 살아 있음)
    db.exec('DELETE FROM messages WHERE id = 2');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM likes').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM files').get().n, 0);
    assert.equal(Number(db.prepare("INSERT INTO messages (body, created_at) VALUES ('셋', 3)").run().lastInsertRowid), 3);
    db.close();
    openDb(file).close(); // 두 번 열어도 괜찮다
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('입력 검증', async () => {
  const post = (body) => call('/api/messages', { method: 'POST', body });
  assert.equal((await post({ body: '   ' })).status, 400);
  assert.equal((await post({ body: 'ㅋ'.repeat(301) })).status, 400);
  assert.equal((await post({ body: 'ㅋ'.repeat(300) })).status, 200);
  assert.equal((await post({ body: 123 })).status, 400);
  assert.equal((await post({})).status, 400);
  assert.equal((await call('/api/messages/999', { method: 'PATCH', body: { body: 'x' } })).status, 404);
  assert.equal((await call('/api/rooms', { method: 'POST', body: {} })).status, 404); // 방 만들기 없음
  assert.equal((await call('/api/messages', { method: 'PUT', body: {} })).status, 405);
});

test('CSRF·콘텐츠 타입·보안 헤더·경로 조작', async () => {
  const evil = await call('/api/messages', { method: 'POST', body: { body: 'x' }, headers: { Origin: 'https://evil.example' } });
  assert.equal(evil.status, 403);
  const form = await fetch(`${base}/api/messages`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'body=x' });
  assert.equal(form.status, 415);
  const same = await call('/api/messages', { method: 'POST', body: { body: 'ok' }, headers: { Origin: base } });
  assert.equal(same.status, 200);

  const page = await call('/');
  assert.equal(page.status, 200);
  const bg = await fetch(`${base}/bg.jpg`);
  assert.equal(bg.status, 200);
  assert.equal(bg.headers.get('content-type'), 'image/jpeg');
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');

  for (const p of ['/../server.js', '/%2e%2e/server.js', '/..%2fserver.js', '/%2e%2e%2flib%2fdb.js', '/%E0%A4%A']) {
    const r = await call(p);
    assert.notEqual(r.status, 200, p);
    assert.ok(!r.text.includes('createApp'), p);
  }
});

test('도배 제한', async () => {
  stop();
  await start({ rateLimit: true });
  const statuses = [];
  for (let i = 0; i < 32; i++) statuses.push((await send(`${i}`)).status);
  assert.equal(statuses.filter((s) => s === 200).length, 30);
  assert.equal(statuses.at(-1), 429);
});

const KEY_A = 'a'.repeat(32);
const KEY_B = 'b'.repeat(32);

test('답장(인용) — 원문이 같이 오고, 원문이 지워지면 비어 있다', async () => {
  const q = await send('맨날 간식만 먹고!!!');
  const r = await send('잔소리 그만!!', { replyTo: q.json.message.id });
  assert.deepEqual(r.json.message.reply, { id: q.json.message.id, body: '맨날 간식만 먹고!!!' });
  assert.equal((await send('x', { replyTo: 999999 })).status, 404);
  await call(`/api/messages/${q.json.message.id}`, { method: 'DELETE', body: {}, headers: { 'X-Edit-Token': q.json.token } });
  const hist = await call('/api/messages');
  assert.deepEqual(hist.json.messages.map((m) => m.reply), [{ id: q.json.message.id, body: null }]);
});

test('수정·삭제는 보낸 사람(수정 키)만 + 실시간 반영', async () => {
  const a = await send('원래 글');
  const b = await send('남의 글');
  const mid = a.json.message.id;
  const events = listen(2, 0, ['edit', 'delete']);
  await tick();

  const patch = (token, body = '해킹') => call(`/api/messages/${mid}`, { method: 'PATCH', body: { body }, headers: token ? { 'X-Edit-Token': token } : {} });
  assert.equal((await patch(null)).status, 403);
  assert.equal((await patch('z'.repeat(32))).status, 403);
  assert.equal((await patch(b.json.token)).status, 403); // 다른 메시지의 키로는 안 됨
  assert.equal((await call(`/api/messages/${mid}`, { method: 'DELETE', body: {}, headers: { 'X-Edit-Token': b.json.token } })).status, 403);

  assert.equal((await patch(a.json.token, '고친 글')).status, 200);
  assert.equal((await call('/api/messages')).json.messages[0].body, '고친 글');
  const del = await call(`/api/messages/${mid}`, { method: 'DELETE', body: {}, headers: { 'X-Edit-Token': a.json.token } });
  assert.equal(del.status, 200);
  assert.deepEqual((await call('/api/messages')).json.messages.map((m) => m.body), ['남의 글']);
  assert.deepEqual(await events, [{ ev: 'edit', id: mid, body: '고친 글' }, { ev: 'delete', id: mid }]);
});

test('좋아요 — 브라우저당 한 번, 다시 누르면 취소, 실시간 반영', async () => {
  const mid = (await send('좋아요 눌러줘')).json.message.id;
  const like = (key) => call(`/api/messages/${mid}/like`, { method: 'POST', body: {}, headers: key ? { 'X-Device-Key': key } : {} });
  const events = listen(3, 0, ['like']);
  await tick();

  assert.deepEqual((await like(KEY_A)).json, { liked: true, likes: 1 });
  assert.deepEqual((await like(KEY_B)).json, { liked: true, likes: 2 });
  assert.deepEqual((await like(KEY_A)).json, { liked: false, likes: 1 });
  assert.equal((await like(null)).status, 400);

  const hist = await call('/api/messages', { headers: { 'X-Device-Key': KEY_B } });
  assert.equal(hist.json.messages[0].likes, 1);
  assert.deepEqual(hist.json.liked, [mid]);
  assert.deepEqual((await call('/api/messages', { headers: { 'X-Device-Key': KEY_A } })).json.liked, []);
  assert.deepEqual((await events).map((e) => e.likes), [1, 2, 1]);
});

/* ---------- 사진·파일 첨부 ---------- */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const seg = (marker, payload) => {
  const len = Buffer.alloc(2); len.writeUInt16BE(payload.length + 2);
  return Buffer.concat([Buffer.from([0xFF, marker]), len, payload]);
};
// 촬영 위치·주석이 들어 있는 JPEG (구조만 맞춘 가짜)
const JPEG = Buffer.concat([
  Buffer.from([0xFF, 0xD8]),
  seg(0xE0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')),
  seg(0xE1, Buffer.from('Exif\0\0GPS-SECRET-37.5665N', 'latin1')),
  seg(0xFE, Buffer.from('COMMENT-SECRET', 'latin1')),
  seg(0xDA, Buffer.alloc(10)),
  Buffer.from([1, 2, 3, 0xFF, 0xD9]),
]);

async function up(buf, name = 'a.png', headers = {}) {
  const res = await fetch(`${base}/api/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name), ...headers },
    body: buf,
  });
  let json = null;
  try { json = await res.json(); } catch { /* 본문 없음 */ }
  return { status: res.status, json };
}
async function get(p) {
  const res = await fetch(base + p);
  return { status: res.status, headers: res.headers, buf: Buffer.from(await res.arrayBuffer()) };
}

test('첨부 — 올리고, 메시지에 붙이고, 모두가 받고, 지우면 파일도 사라진다', async () => {
  const f = await up(PNG, '고양이.png');
  assert.equal(f.status, 200);
  assert.match(f.json.file.id, /^[\w-]{22}$/);
  assert.deepEqual({ ...f.json.file, id: 0 }, { id: 0, name: '고양이.png', size: PNG.length, image: true });
  assert.equal((await get(`/uploads/${f.json.file.id}`)).status, 404); // 아직 안 보낸 건 아무도 못 봄

  const incoming = listen(1);
  await tick();
  const m = await send('', { files: [f.json.file.id] }); // 글 없이 사진만
  assert.equal(m.status, 200);
  const url = `/uploads/${f.json.file.id}`;
  assert.deepEqual(m.json.message.files, [{ id: f.json.file.id, name: '고양이.png', size: PNG.length, image: true, url }]);
  assert.deepEqual((await incoming)[0].files, m.json.message.files);
  assert.deepEqual((await call('/api/messages')).json.messages[0].files, m.json.message.files);

  const img = await get(url);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.match(img.headers.get('content-disposition'), /^inline;/);
  assert.equal(img.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(img.buf.equals(PNG));

  // 한 번 붙인 첨부는 다른 메시지에 다시 못 붙인다
  assert.equal((await send('또', { files: [f.json.file.id] })).status, 400);

  // 사진만 있는 메시지는 글을 비워도 수정 가능
  const patch = await call(`/api/messages/${m.json.message.id}`, { method: 'PATCH', body: { body: '' }, headers: { 'X-Edit-Token': m.json.token } });
  assert.equal(patch.status, 200);

  const del = await call(`/api/messages/${m.json.message.id}`, { method: 'DELETE', body: {}, headers: { 'X-Edit-Token': m.json.token } });
  assert.equal(del.status, 200);
  await tick();
  assert.equal((await get(url)).status, 404);
  assert.ok(!existsSync(path.join(app.uploadDir, f.json.file.id)));
});

test('첨부 — 사진인 척한 파일은 내려받기로만, 사진의 위치 정보는 지운다', async () => {
  const html = await up(Buffer.from('<html><script>alert(1)</script></html>'), 'evil.png');
  assert.equal(html.json.file.image, false); // 확장자가 아니라 내용으로 판단
  const jpg = await up(JPEG, '사진.jpg');
  assert.equal(jpg.json.file.image, true);
  const bad = await up(Buffer.from([0xFF, 0xD8, 0xFF, 0x00, 0x01]), 'broken.jpg');
  assert.equal(bad.json.file.image, false);
  const name = await up(Buffer.from('x'), '../../etc/passwd\n.txt');
  assert.equal(name.json.file.name, '.._.._etc_passwd_.txt');
  await send('', { files: [html.json.file.id, jpg.json.file.id, bad.json.file.id, name.json.file.id] });

  const h = await get(`/uploads/${html.json.file.id}`);
  assert.equal(h.headers.get('content-type'), 'application/octet-stream');
  assert.match(h.headers.get('content-disposition'), /^attachment;/);
  assert.equal(h.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.equal((await get(`/uploads/${bad.json.file.id}`)).headers.get('content-type'), 'application/octet-stream');

  const j = await get(`/uploads/${jpg.json.file.id}`);
  assert.equal(j.headers.get('content-type'), 'image/jpeg');
  assert.ok(j.buf.includes('JFIF'));
  assert.ok(!j.buf.includes('GPS-SECRET'));
  assert.ok(!j.buf.includes('COMMENT-SECRET'));
  assert.ok(j.buf.subarray(-5).equals(Buffer.from([1, 2, 3, 0xFF, 0xD9])));
  assert.equal(jpg.json.file.size, j.buf.length);
  // 디스크에도 지운 상태로 저장
  assert.ok(!readFileSync(path.join(app.uploadDir, jpg.json.file.id)).includes('GPS-SECRET'));
});

test('첨부 — 입력 검증', async () => {
  const noName = await fetch(`${base}/api/uploads`, { method: 'POST', body: PNG });
  assert.equal(noName.status, 400);
  assert.equal((await up(Buffer.alloc(0))).status, 400);
  assert.equal((await up(PNG, 'a.png', { Origin: 'https://evil.example' })).status, 403);

  // 15MB 넘는다고 미리 밝히면 본문을 받기 전에 거절
  const tooBig = await new Promise((resolve, reject) => {
    const r = http.request(`${base}/api/uploads`, {
      method: 'POST', headers: { 'X-File-Name': 'big.bin', 'Content-Length': String(15 * 1024 * 1024 + 1) },
    }, (res) => { res.resume(); resolve(res.statusCode); });
    r.on('error', reject);
    r.flushHeaders();
  });
  assert.equal(tooBig, 413);

  const ids = [];
  for (let i = 0; i < 11; i++) ids.push((await up(PNG)).json.file.id);
  assert.equal((await send('', { files: ids })).status, 400);           // 11개
  assert.equal((await send('', { files: [ids[0], ids[0]] })).status, 400); // 같은 파일 두 번
  assert.equal((await send('', { files: ['x'.repeat(22)] })).status, 400); // 없는 첨부
  assert.equal((await send('', { files: ['../../server.js'] })).status, 400);
  assert.equal((await send('', { files: 'abc' })).status, 400);
  assert.equal((await send('', { files: [] })).status, 400);             // 글도 첨부도 없음
  // 실패한 메시지는 남지 않고, 첨부는 그대로 다시 쓸 수 있다
  assert.equal((await call('/api/messages')).json.messages.length, 0);
  assert.equal((await send('', { files: ids.slice(0, 10) })).status, 200);
  assert.equal((await call('/api/messages')).json.messages[0].files.length, 10);

  const font = await get('/fonts/MyFont.ttf');
  assert.equal(font.status, 200);
  assert.equal(font.headers.get('content-type'), 'font/ttf');
});

test('첨부 — 저장 공간이 차면 가장 오래된 첨부부터 지운다', async () => {
  stop();
  await start({ maxUploadBytes: PNG.length * 2 + 10 });
  const a = (await up(PNG)).json.file.id;
  await send('', { files: [a] });
  const b = (await up(PNG)).json.file.id;
  await send('', { files: [b] });
  const c = await up(PNG);
  assert.equal(c.status, 200);
  await send('', { files: [c.json.file.id] });
  await tick();
  assert.equal((await get(`/uploads/${a}`)).status, 404);
  assert.equal((await get(`/uploads/${b}`)).status, 200);
  assert.equal((await get(`/uploads/${c.json.file.id}`)).status, 200);
  // 지워진 첨부는 메시지 목록에서도 빠진다
  assert.deepEqual((await call('/api/messages')).json.messages.map((m) => m.files.length), [0, 1, 1]);

  // 보내지 않은 첨부만으로 꽉 차 있으면 더는 못 올린다
  stop();
  await start({ maxUploadBytes: PNG.length + 10 });
  assert.equal((await up(PNG)).status, 200);
  assert.equal((await up(PNG)).status, 507);
});

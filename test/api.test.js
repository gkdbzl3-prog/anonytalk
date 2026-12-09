// 통합 테스트: npm test  (대화방은 하나뿐이라 테스트마다 빈 서버를 새로 띄운다)
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../server.js';

let app; let server; let base;

async function start(opts) {
  app = createApp({ dbFile: ':memory:', rateLimit: false, ...opts });
  server = http.createServer(app.handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
}
beforeEach(() => start());
afterEach(() => { app.close(); server.close(); });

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
  assert.deepEqual(Object.keys(hist.json.messages[0]).sort(), ['at', 'body', 'id', 'likes', 'reply']);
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
  app.close(); server.close();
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

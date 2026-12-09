// 웹 푸시 테스트: 실제 푸시 서버 대신 가짜를 끼워 보낸 내용을 받아 본다
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { rmSync } from 'node:fs';
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto';
import { createApp } from '../server.js';
import { encrypt, validSubscription, vapidAuth, loadVapid, makeVapidKeys } from '../lib/push.js';

let app; let server; let base; let pushed; let pushStatus;

async function start() {
  pushed = [];
  pushStatus = 201;
  const pushFetch = async (url, opts) => {
    pushed.push({ url, headers: opts.headers, body: Buffer.from(opts.body) });
    return new Response(null, { status: pushStatus });
  };
  app = createApp({ dbFile: ':memory:', rateLimit: false, pushFetch, pushSubject: 'https://anonytalk.test' });
  server = http.createServer(app.handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
}
beforeEach(() => start());
afterEach(() => { app.close(); server.close(); rmSync(app.uploadDir, { recursive: true, force: true }); });

async function call(path, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(base + path, {
    method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}
const send = (body, extra = {}) => call('/api/messages', { method: 'POST', body: { body, ...extra } });
const like = (id, deviceKey, token) => call(`/api/messages/${id}/like`, {
  method: 'POST',
  body: {},
  headers: { 'X-Device-Key': deviceKey, ...(token ? { 'X-Edit-Token': token } : {}) },
});
const tick = () => new Promise((r) => setTimeout(r, 100));

/** 알림을 켠 가짜 브라우저: 브라우저가 만드는 것과 같은 모양의 구독 정보와 복호화 키 */
function fakeBrowser(endpoint = `https://fcm.googleapis.com/fcm/send/${randomBytes(8).toString('hex')}`) {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return { ecdh, auth, sub: { endpoint, expirationTime: null, keys: { p256dh: ecdh.getPublicKey('base64url'), auth: auth.toString('base64url') } } };
}

/** 받은 기기 쪽에서 푸는 방법(RFC 8291) — 서버 구현과 따로 짠 것 */
function decrypt(buf, { ecdh, auth }) {
  const salt = buf.subarray(0, 16);
  const idlen = buf[20];
  const asPublic = buf.subarray(21, 21 + idlen);
  const ct = buf.subarray(21 + idlen);
  const hk = (ikm, s, info, len) => Buffer.from(hkdfSync('sha256', ikm, s, info, len));
  const ikm = hk(ecdh.computeSecret(asPublic), auth, Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), asPublic]), 32);
  const d = createDecipheriv('aes-128-gcm', hk(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16), hk(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  d.setAuthTag(ct.subarray(-16));
  const pt = Buffer.concat([d.update(ct.subarray(0, -16)), d.final()]);
  let i = pt.length - 1;
  while (pt[i] === 0) i -= 1;
  assert.equal(pt[i], 2, '마지막 레코드 표시');
  return JSON.parse(pt.subarray(0, i).toString('utf8'));
}

test('암호화가 RFC 8291 예시와 똑같다', () => {
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url'));
  const out = encrypt('When I grow up, I want to be a watermelon', {
    p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  }, { salt: Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'), ecdh });
  assert.equal(out.toString('base64url'),
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
});

test('서버 인증(VAPID) 서명이 공개 키로 확인된다', () => {
  const vapid = loadVapid(makeVapidKeys());
  const hdr = vapidAuth('https://fcm.googleapis.com/fcm/send/abc', vapid, 'https://anonytalk.test', 1_700_000_000_000);
  const [, jwt, k] = hdr.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.equal(k, vapid.publicKey);
  const [h, c, sig] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { typ: 'JWT', alg: 'ES256' });
  assert.deepEqual(JSON.parse(Buffer.from(c, 'base64url')), { aud: 'https://fcm.googleapis.com', exp: 1_700_000_000 + 12 * 3600, sub: 'https://anonytalk.test' });
  const raw = Buffer.from(k, 'base64url');
  const pub = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') }, format: 'jwk' });
  assert.ok(verify('sha256', Buffer.from(`${h}.${c}`), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));
});

test('알림은 브라우저 회사 푸시 서버로만 보낸다', () => {
  const keys = fakeBrowser().sub.keys;
  for (const ok of ['https://fcm.googleapis.com/fcm/send/x', 'https://jmt17.google.com/fcm/send/x', 'https://updates.push.services.mozilla.com/wpush/v2/x',
    'https://web.push.apple.com/QK', 'https://wns2-bl2p.notify.windows.com/w/?token=x']) {
    assert.ok(validSubscription({ endpoint: ok, keys }), ok);
  }
  for (const bad of ['http://fcm.googleapis.com/x', 'https://127.0.0.1/x', 'https://localhost/x', 'https://evil.com/fcm.googleapis.com',
    'https://fcm.googleapis.com.evil.com/x', 'https://google.com/x', 'https://evil.jmt17.google.com.evil/x', 'https://fcm.googleapis.com:8443/x', 'https://u:p@fcm.googleapis.com/x', 'file:///etc/passwd', 'x'.repeat(2000)]) {
    assert.equal(validSubscription({ endpoint: bad, keys }), null, bad);
  }
  assert.equal(validSubscription({ endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'abc', auth: keys.auth } }), null);
  assert.equal(validSubscription({ endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: keys.p256dh, auth: 'abc' } }), null);
  assert.equal(validSubscription(null), null);
  assert.equal(validSubscription('x'), null);
});

test('내 말에 답장이 오면 내 기기로만 알림이 간다', async () => {
  const key = (await call('/api/push/key')).json.key;
  assert.equal(Buffer.from(key, 'base64url').length, 65);
  assert.equal((await call('/api/push/key')).json.key, key); // 같은 키 유지

  const me = fakeBrowser();
  const other = fakeBrowser();
  const mine = await send('햄최몇', { push: me.sub });
  const theirs = await send('난 2개', { push: other.sub });
  assert.equal(mine.status, 200);
  // 응답·목록에는 알림 주소가 드러나지 않는다
  assert.ok(!JSON.stringify((await call('/api/messages')).json).includes('fcm.googleapis.com'));

  await send('그냥 하는 말');           // 답장 아님 → 알림 없음
  await send('ㅋㅋ', { replyTo: theirs.json.message.id }); // 남의 말에 답장 → 그 사람한테만
  await tick();
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].url, other.sub.endpoint);

  pushed.length = 0;
  const reply = await send('1개 반?', { replyTo: mine.json.message.id });
  await tick();
  assert.equal(pushed.length, 1);
  const p = pushed[0];
  assert.equal(p.url, me.sub.endpoint);
  assert.equal(p.headers['Content-Encoding'], 'aes128gcm');
  assert.equal(p.headers.Urgency, 'high');
  assert.match(p.headers.TTL, /^\d+$/);
  assert.match(p.headers.Authorization, new RegExp(`^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${key}$`));
  assert.deepEqual(decrypt(p.body, me), { title: '내 말에 답장이 왔어요', body: '1개 반?', id: reply.json.message.id });

  // 내가 내 말에 답장하면 알림 안 감
  pushed.length = 0;
  await send('아 나도 몰라', { replyTo: mine.json.message.id, push: me.sub });
  await tick();
  assert.equal(pushed.length, 0);

  // 사진만 보낸 답장은 "📎 첨부파일"
  const up = await fetch(`${base}/api/uploads`, { method: 'POST', headers: { 'X-File-Name': 'a.png' }, body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64') }).then((r) => r.json());
  await send('', { replyTo: mine.json.message.id, files: [up.file.id] });
  await tick();
  assert.equal(decrypt(pushed[0].body, me).body, '📎 첨부파일');
});

test('이상한 알림 주소는 무시하고 메시지는 보낸다', async () => {
  const m = await send('x', { push: { endpoint: 'http://169.254.169.254/latest', keys: fakeBrowser().sub.keys } });
  assert.equal(m.status, 200);
  await send('y', { replyTo: m.json.message.id });
  await tick();
  assert.equal(pushed.length, 0);
});

test('다른 사람이 누른 하트는 알림을 켠 메시지 작성자에게만 간다', async () => {
  const me = fakeBrowser();
  const other = fakeBrowser();
  const mine = (await send('하트 받을 메시지', { push: me.sub })).json;
  await send('다른 사람이 쓴 메시지', { push: other.sub });
  const untracked = (await send('알림을 켜지 않은 메시지')).json.message.id;
  const myDevice = randomBytes(24).toString('hex');
  const otherDevice = randomBytes(24).toString('hex');
  const mid = mine.message.id;

  assert.deepEqual((await like(mid, myDevice, mine.token)).json, { liked: true, likes: 1 });
  assert.deepEqual((await like(untracked, otherDevice)).json, { liked: true, likes: 1 });
  assert.equal(pushed.length, 0);

  assert.deepEqual((await like(mid, otherDevice)).json, { liked: true, likes: 2 });
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].url, me.sub.endpoint);
  assert.deepEqual(decrypt(pushed[0].body, me), {
    type: 'like', title: '내 말에 하트가 달렸어요', body: '하트 받을 메시지', id: mid,
  });

  assert.deepEqual((await like(mid, otherDevice)).json, { liked: false, likes: 1 });
  assert.equal(pushed.length, 1);
});

test('알림을 나중에 켜면 수정 키로 확인된 내 메시지에만 이어진다', async () => {
  const me = fakeBrowser();
  const a = await send('알림 켜기 전에 쓴 말');
  const b = await send('남의 말');
  const watch = (items, push = me.sub) => call('/api/push/watch', { method: 'POST', body: { push, items } });

  const r = await watch([{ id: a.json.message.id, token: a.json.token }, { id: b.json.message.id, token: a.json.token }, { id: 999, token: a.json.token }]);
  assert.deepEqual(r.json, { ok: true, watched: 1 }); // 남의 말·없는 말은 안 이어짐
  assert.equal((await watch([{ id: a.json.message.id, token: a.json.token }], { endpoint: 'https://127.0.0.1/x', keys: me.sub.keys })).status, 400);
  assert.equal((await watch(Array.from({ length: 51 }, () => ({ id: 1, token: 'x' })))).status, 400);
  assert.equal((await watch('nope')).status, 400);

  await send('답장1', { replyTo: b.json.message.id });
  await tick();
  assert.equal(pushed.length, 0);
  await send('답장2', { replyTo: a.json.message.id });
  await tick();
  assert.equal(pushed.length, 1);
  assert.equal(decrypt(pushed[0].body, me).body, '답장2');

  assert.equal((await like(a.json.message.id, randomBytes(24).toString('hex'))).status, 200);
  assert.equal(pushed.length, 2);
  assert.equal(pushed[1].url, me.sub.endpoint);
  assert.equal(decrypt(pushed[1].body, me).type, 'like');
});

test('알림을 끈 기기(푸시 서버가 410)는 지우고, 메시지를 지우면 알림도 끊긴다', async () => {
  const me = fakeBrowser();
  const a = await send('a', { push: me.sub });
  pushStatus = 410;
  await send('r1', { replyTo: a.json.message.id });
  await tick();
  assert.equal(pushed.length, 1);
  pushStatus = 201;
  await send('r2', { replyTo: a.json.message.id });
  await tick();
  assert.equal(pushed.length, 1); // 지워진 주소로는 더 안 보냄

  const b = await send('b', { push: me.sub }); // 다시 켜면 다시 감
  await send('r3', { replyTo: b.json.message.id });
  await tick();
  assert.equal(pushed.length, 2);
  await call(`/api/messages/${b.json.message.id}`, { method: 'DELETE', body: {}, headers: { 'X-Edit-Token': b.json.token } });
  const c = await send('c');
  assert.equal((await send('r4', { replyTo: c.json.message.id })).status, 200);
  await tick();
  assert.equal(pushed.length, 2);
});

test('푸시 서버가 죽어 있어도 메시지와 하트는 정상', async () => {
  app.close(); server.close(); rmSync(app.uploadDir, { recursive: true, force: true });
  app = createApp({ dbFile: ':memory:', rateLimit: false, pushFetch: async () => { throw new Error('network down'); } });
  server = http.createServer(app.handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const a = await send('a', { push: fakeBrowser().sub });
  assert.equal((await send('b', { replyTo: a.json.message.id })).status, 200);
  const reaction = await like(a.json.message.id, randomBytes(24).toString('hex'));
  assert.equal(reaction.status, 200);
  assert.deepEqual(reaction.json, { liked: true, likes: 1 });
  await tick();
});

// 웹 푸시: 내 말에 답장이 오면 폰·컴퓨터에 알림을 보낸다.
// 외부 패키지 없이 node:crypto 로 구현 — 메시지 암호화는 RFC 8291(aes128gcm), 서버 인증은 RFC 8292(VAPID).
import {
  createCipheriv, createECDH, createPrivateKey, generateKeyPairSync, hkdfSync, randomBytes, sign,
} from 'node:crypto';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const unb64u = (s) => Buffer.from(typeof s === 'string' ? s : '', 'base64url');

// 알림은 브라우저 회사들의 푸시 서버로만 보낸다(아무 주소나 받으면 서버가 내부망 등으로 요청을 보내게 악용될 수 있음)
// 크롬·삼성 인터넷 등 = FCM(크로미움 기반 일부는 jmt17.google.com), 파이어폭스 = Mozilla, 사파리(아이폰) = Apple, 엣지 = Windows
const PUSH_HOSTS = ['fcm.googleapis.com', 'jmt17.google.com', 'push.services.mozilla.com', 'push.apple.com', 'notify.windows.com'];

/** 브라우저가 준 알림 구독 정보를 검사한다. 이상하면 null */
export function validSubscription(sub) {
  if (!sub || typeof sub !== 'object') return null;
  const { endpoint, keys } = sub;
  if (typeof endpoint !== 'string' || endpoint.length > 1024) return null;
  let u;
  try { u = new URL(endpoint); } catch { return null; }
  if (u.protocol !== 'https:' || u.port || u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  if (!PUSH_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return null;
  const p256dh = unb64u(keys?.p256dh);
  const auth = unb64u(keys?.auth);
  if (p256dh.length !== 65 || p256dh[0] !== 0x04 || auth.length !== 16) return null;
  return { endpoint, p256dh: b64u(p256dh), auth: b64u(auth) };
}

/** 서버 알림 키(VAPID) 새로 만들기. 저장용 JWK */
export function makeVapidKeys() {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return privateKey.export({ format: 'jwk' });
}

/** 저장해 둔 JWK 로 서명 키와, 브라우저에 줄 공개 키(65바이트, base64url)를 만든다 */
export function loadVapid(jwk) {
  return {
    privateKey: createPrivateKey({ key: jwk, format: 'jwk' }),
    publicKey: b64u(Buffer.concat([Buffer.from([0x04]), unb64u(jwk.x), unb64u(jwk.y)])),
  };
}

/** 푸시 서버에 "이 서버가 보낸 것"임을 증명하는 헤더 (12시간짜리 ES256 JWT) */
export function vapidAuth(endpoint, vapid, subject, now = Date.now()) {
  const enc = (o) => b64u(JSON.stringify(o));
  const data = `${enc({ typ: 'JWT', alg: 'ES256' })}.${enc({
    aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject,
  })}`;
  const sig = sign('sha256', Buffer.from(data), { key: vapid.privateKey, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${data}.${b64u(sig)}, k=${vapid.publicKey}`;
}

/** 알림 내용을 받는 기기만 풀 수 있게 암호화 (RFC 8291). salt·ecdh 는 테스트용으로만 넘긴다 */
export function encrypt(payload, { p256dh, auth }, { salt = randomBytes(16), ecdh } = {}) {
  const uaPublic = unb64u(p256dh);
  let as = ecdh;
  if (!as) { as = createECDH('prime256v1'); as.generateKeys(); }
  const asPublic = as.getPublicKey();
  const shared = as.computeSecret(uaPublic);
  const hkdf = (ikm, salt2, info, len) => Buffer.from(hkdfSync('sha256', ikm, salt2, info, len));
  const ikm = hkdf(shared, unb64u(auth), Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32);
  const cek = hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(payload), Buffer.from([0x02])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

/** 알림 하나 보내기. 푸시 서버의 응답 코드를 돌려준다(404·410 이면 그 구독은 끝난 것) */
export async function sendPush(sub, payload, vapid, { subject, fetchImpl = fetch, ttl = 24 * 3600 }) {
  const res = await fetchImpl(sub.endpoint, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    headers: {
      Authorization: vapidAuth(sub.endpoint, vapid, subject),
      TTL: String(ttl),
      Urgency: 'high',
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
    },
    body: encrypt(JSON.stringify(payload), sub),
  });
  await res.arrayBuffer().catch(() => {});
  return res.status;
}

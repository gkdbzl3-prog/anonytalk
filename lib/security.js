import crypto from 'node:crypto';

export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('base64url');

/** 문자열을 상수 시간에 비교 */
export function safeEqual(a, b) {
  const A = Buffer.from(String(a));
  const B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

/** 메모리 기반 슬라이딩 윈도 제한기 (도배 방지) */
export class RateLimiter {
  constructor() {
    this.hits = new Map();
    this.timer = setInterval(() => this.sweep(), 60_000);
    this.timer.unref();
  }
  /** key 로 windowMs 동안 limit 번까지 허용. 허용되면 true */
  take(key, limit, windowMs) {
    const now = Date.now();
    const arr = (this.hits.get(key) || []).filter((t) => now - t < windowMs);
    const ok = arr.length < limit;
    if (ok) arr.push(now);
    this.hits.set(key, arr);
    return ok;
  }
  sweep() {
    const now = Date.now();
    for (const [k, arr] of this.hits) {
      if (!arr.length || now - arr[arr.length - 1] > 3_600_000) this.hits.delete(k);
    }
  }
}

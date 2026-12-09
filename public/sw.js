'use strict';
// anonytalk 알림 담당 (서비스 워커): 답장·하트 알림을 띄우고, 누르면 대화방을 연다.
// 다른 일(오프라인 저장 등)은 하지 않는다.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { /* 형식이 이상하면 기본 문구 */ }
  const type = d.type === 'like' ? 'like' : 'reply';
  e.waitUntil(self.registration.showNotification(String(d.title || '내 말에 답장이 왔어요'), {
    body: String(d.body || ''),
    tag: d.id ? `${type}-${d.id}` : type,
    icon: '/icon-192.png',
    data: { url: '/' },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) if ('focus' in w) return w.focus();
    return self.clients.openWindow('/');
  })());
});

/* Kantljus admin – service worker för mobilnotiser från chatten.
   Notisen skickas utan innehåll. Telefonen hämtar själv texten från admin (med inloggningen). */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('push', (e) => {
  e.waitUntil((async () => {
    let titel = 'Kantljus', text = 'Nytt meddelande i chatten', kanal = 'alla';
    try {
      const r = await fetch('/api/chatt/notis', { credentials: 'include', cache: 'no-store' });
      if (r.ok) { const j = await r.json(); if (j && j.text) { titel = j.titel; text = j.text; kanal = j.kanal; } }
    } catch {}
    const fonster = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (fonster.some((c) => c.focused && c.visibilityState === 'visible' && /#chatt/.test(c.url))) return;
    await self.registration.showNotification(titel, {
      body: text, tag: 'kantljus-chatt-' + kanal, renotify: true,
      icon: '/img/app-192.png', badge: '/img/app-badge.png', data: { url: '/admin#chatt' },
    });
  })());
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const url = e.notification.data?.url || '/admin#chatt';
    const fonster = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const f = fonster.find((c) => new URL(c.url).pathname.startsWith('/admin'));
    if (f) { await f.focus(); try { await f.navigate(url); } catch {} return; }
    await self.clients.openWindow(url);
  })());
});

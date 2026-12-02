// Misä. service worker: vain ilmoitukset (ei välimuistia). Push tulee salattuna JSONina {title, body, url, tag};
// jos sisältö puuttuu, viimeisin ilmoitus haetaan palvelimen postilaatikosta.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

async function subId() {
  const sub = await self.registration.pushManager.getSubscription();
  if (!sub) return null;
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sub.endpoint));
  return btoa(String.fromCharCode(...new Uint8Array(h))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '').slice(0, 32);
}

self.addEventListener('push', (e) => {
  e.waitUntil((async () => {
    let m = null;
    try { m = e.data ? e.data.json() : null; } catch (err) { m = null; }
    if (!m) {
      try {
        const id = await subId();
        const box = id ? await (await fetch('/tv/api/push/inbox?id=' + id)).json() : [];
        m = box[0] || null;
      } catch (err) { m = null; }
    }
    m = m || { title: 'Misä.', body: 'Listallasi on uutta.', url: '/tv/' };
    await self.registration.showNotification(m.title, {
      body: m.body, tag: m.tag || undefined, data: { url: m.url || '/tv/' },
      icon: '/tv/icon-512.png', badge: '/tv/favicon-32.png',
    });
  })());
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/tv/', self.location.origin).href;
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = all.find((c) => c.url.startsWith(self.location.origin + '/tv/'));
    if (open) { await open.focus(); return open.navigate(url); }
    return self.clients.openWindow(url);
  })());
});

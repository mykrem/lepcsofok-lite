// Lépcsőfok service worker — csak a telepíthetőséghez és egy offline üzenethez.
// Szándékosan NEM gyorsítótáraz semmit: a feladatok úgysem tárolódnak, és így
// frissítés után sosem ragad be régi verzió.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

const OFFLINE = `<!DOCTYPE html><html lang="hu"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Lépcsőfok – offline</title><body style="font-family:system-ui;background:#0f1420;color:#e6e9f2;display:grid;place-items:center;min-height:100vh;margin:0;text-align:center;padding:20px">
<div><div style="font-size:48px">📶</div><h2>Nincs kapcsolat</h2><p>A Lépcsőfok a szerveren generál minden feladatot, ezért internet (vagy a Pi elérése) kell hozzá.</p>
<button onclick="location.reload()" style="font:inherit;padding:10px 18px;border-radius:10px;border:0;background:#1d4ed8;color:#fff">Újra</button></div></body></html>`;

self.addEventListener('fetch', (e) => {
  if (e.request.mode !== 'navigate') return; // minden más megy a hálózatra, változatlanul
  e.respondWith(fetch(e.request).catch(() => new Response(OFFLINE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })));
});

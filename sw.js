// Muda este número sempre que publicares uma versão nova.
const CACHE = 'orcamentos-v36';
const LIBS = 'orcamentos-libs-v1';   // bibliotecas externas com versão fixa (leitor de PDF): guardadas de vez
const ASSETS = ['./', './index.html', './manifest.webmanifest', './icon-192.png', './icon-512.png', './icon.svg', './apple-touch-icon.png'];
self.addEventListener('install', e => { self.skipWaiting(); e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS.map(u => new Request(u, {cache: 'reload'}))))); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE && k !== LIBS && k !== 'fotos-v1').map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
// Rede primeiro, sem cache do browser, para apanhar logo as atualizações; cache só sem internet.
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method === 'GET' && u.hostname === 'cdn.jsdelivr.net' && /@\d+\.\d+\.\d+\//.test(u.pathname)) {
    // cache primeiro: o endereço tem a versão, por isso o conteúdo nunca muda
    e.respondWith(caches.open(LIBS).then(c => c.match(e.request).then(hit => hit || fetch(e.request).then(r => { if (r.ok) c.put(e.request, r.clone()); return r; }))));
    return;
  }
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  e.respondWith(
    fetch(e.request, {cache: 'no-cache'}).then(r => { const cp = r.clone(); caches.open(CACHE).then(c => c.put(e.request, cp)); return r; })
      .catch(() => caches.match(e.request, {ignoreSearch: true}).then(r => r || caches.match('./index.html')))
  );
});

const CACHE = "flowork-remote-v3";
const ASSETS = ["/", "/index.html", "/e2e.js", "/app.js", "/style.css", "/manifest.webmanifest"];

self.addEventListener("install", (event) => {
	event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(ASSETS)).catch(() => undefined));
	self.skipWaiting();
});

self.addEventListener("activate", (event) => {
	event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)))));
	self.clients.claim();
});

self.addEventListener("fetch", (event) => {
	const request = event.request;
	if (request.method !== "GET") return;
	const url = new URL(request.url);
	if (url.origin !== location.origin || url.pathname.startsWith("/api/") || url.pathname === "/ws" || url.pathname.startsWith("/relay-host")) return;
	event.respondWith(fetch(request).then((response) => {
		if (response.ok) {
			const copy = response.clone();
			void caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => undefined);
		}
		return response;
	}).catch(() => caches.match(request)));
});

self.addEventListener("notificationclick", (event) => {
	event.notification.close();
	event.waitUntil((async () => {
		const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
		for (const client of windows) {
			if ("focus" in client) { await client.focus(); return; }
		}
		await self.clients.openWindow("/");
	})());
});

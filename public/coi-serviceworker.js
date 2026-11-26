/*!
 * WASMCode Cross-Origin Isolation Service Worker
 *
 * Enables SharedArrayBuffer + multi-core WebAssembly Linux on static hosts
 * like GitHub Pages that do not support custom COOP/COEP HTTP headers.
 * Preserves 206 Partial Content & Range headers for demand-paged EROFS disks.
 */
self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.cache === "only-if-cached" && req.mode !== "same-origin") {
    return;
  }

  event.respondWith(
    fetch(req)
      .then((response) => {
        if (response.status === 0 || response.type === "opaque") {
          return response;
        }
        const headers = new Headers(response.headers);
        headers.set("Cross-Origin-Opener-Policy", "same-origin");
        headers.set("Cross-Origin-Embedder-Policy", "credentialless");
        headers.set("Cross-Origin-Resource-Policy", "cross-origin");

        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      })
      .catch((err) => {
        throw err;
      })
  );
});

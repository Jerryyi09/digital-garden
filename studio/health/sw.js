const CACHE_NAME = "garden-health-v3-network-first"
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./config.js",
  "./charts.js",
  "./manifest.webmanifest",
  "./icon.svg",
]

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting()),
  )
})

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith("garden-health-") && k !== CACHE_NAME)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  )
})

self.addEventListener("fetch", (event) => {
  const req = event.request
  if (req.method !== "GET") return
  const url = new URL(req.url)

  // Never cache sensitive health API responses, original medical reports, or AList calls
  if (url.pathname.includes("/health/v1/") || url.pathname.includes("/alist/")) {
    return
  }
  if (url.origin !== self.location.origin) return

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok && res.type === "basic") {
          const copy = res.clone()
          caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {})
        }
        return res
      })
      .catch(async () => {
        const exact = await caches.match(req)
        if (exact) return exact
        const cleanUrl = new URL(req.url)
        cleanUrl.search = ""
        return (await caches.match(cleanUrl.href)) || (await caches.match("./index.html"))
      }),
  )
})

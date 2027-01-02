// Tiny offline service worker for "עולם החברים".
// No build tooling. Two caches:
//  - OFFLINE: the full copy of the games, filled and kept fresh by the page
//    (src/offline.ts). This file only reads it.
//  - CACHE: a small app shell precached on install, plus whatever was fetched
//    before the full copy was ready. Bump CACHE to purge old caches.
const CACHE = 'assaf-friends-v5'
const OFFLINE = 'assaf-offline-v1'
const NAVIGATION_TIMEOUT = 4000
const SHELL = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/favicon.svg',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-512.png',
  '/icon-180.png',
]

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== OFFLINE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

// Look a URL up in one of our caches. By address only, so a Range request finds
// the full file too.
function lookup(url, cacheName) {
  return caches.match(url, { cacheName, ignoreVary: true })
}

// The server answers a MISSING file with index.html and status 200. Never keep
// that under a picture's or a voice clip's name; never keep a partial (206) file.
function isHtml(res) {
  return (res.headers.get('content-type') || '').startsWith('text/html')
}
function canStore(url, res) {
  if (!res || res.status !== 200 || res.type !== 'basic') return false
  return !isHtml(res) || url.pathname.endsWith('/') || url.pathname.endsWith('.html')
}
function store(url, res) {
  if (!canStore(url, res)) return
  const copy = res.clone()
  caches
    .open(CACHE)
    .then((cache) => cache.put(url.href, copy))
    .catch(() => {})
}

// Safari plays <audio> only if a "Range: bytes=0-1" request gets a real 206, and
// a cache holds full files. So cut the asked part out of the stored file.
async function fromCache(request, cached) {
  const range = request.headers.get('range')
  if (!range || cached.status !== 200) return cached
  const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim())
  if (!match || (!match[1] && !match[2])) return cached // not a form we know: the full file is a valid answer

  const body = await cached.arrayBuffer()
  const total = body.byteLength
  let start
  let end = total - 1
  if (match[1]) {
    start = Number(match[1])
    if (match[2]) end = Math.min(Number(match[2]), total - 1)
  } else {
    start = Math.max(total - Number(match[2]), 0) // "bytes=-n" = the last n bytes
  }
  if (start >= total || start > end) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } })
  }
  return new Response(body.slice(start, end + 1), {
    status: 206,
    statusText: 'Partial Content',
    headers: {
      'Content-Type': cached.headers.get('content-type') || 'application/octet-stream',
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
    },
  })
}

// Page loads: network-first (so a new deploy shows up online), but a bad
// connection gets 4 seconds — then the stored app opens, and the late answer
// only refreshes the shell for next time.
async function openPage(network) {
  const late = Symbol('late')
  const timeout = new Promise((resolve) => setTimeout(resolve, NAVIGATION_TIMEOUT, late))
  const res = await Promise.race([network.catch(() => null), timeout])
  const answered = res && res !== late
  // a server error page (the site is restarting during a release) is no better
  // than no answer: open the stored app instead
  if (answered && res.status < 500) return res
  const shell =
    (await lookup('/index.html', OFFLINE)) || (await lookup('/index.html', CACHE)) || (await lookup('/', CACHE))
  return shell || (answered ? res : network)
}

// Everything else of the games.
async function openFile(request, url) {
  // the full offline copy: the page replaces a file there when its content changes
  const offline = await lookup(url.href, OFFLINE)
  if (offline) return fromCache(request, offline)

  // Voice clips & sound effects change content under a STABLE name — go
  // network-first so updates always reach the user (fall back to cache offline).
  if (url.pathname.includes('/voice/') || url.pathname.includes('/sfx/')) {
    try {
      const res = await fetch(request)
      store(url, res)
      return res
    } catch {
      const cached = await lookup(url.href, CACHE)
      return cached ? fromCache(request, cached) : Response.error()
    }
  }

  // Hashed assets, etc.: cache-first, then network (and store it).
  const cached = await lookup(url.href, CACHE)
  if (cached) return fromCache(request, cached)
  const res = await fetch(request)
  store(url, res)
  return res
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return

  // The offline downloader (src/offline.ts) must always reach the real network.
  if (url.searchParams.has('offrev') || url.pathname === '/offline-manifest.json') return

  // The adults' about page (/about/) is its own HTML file with its own
  // style.css and theme.js under stable names. Network-first for all of it, so
  // an update shows up, and the page is never stored as the app shell (an
  // offline launch would open it instead of the games): cache under its own URL.
  if (url.pathname.startsWith('/about')) {
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (res && res.status === 200 && res.type === 'basic') {
            const copy = res.clone()
            caches.open(CACHE).then((cache) => cache.put(request, copy))
          }
          return res
        })
        .catch(() => caches.match(request)),
    )
    return
  }

  if (request.mode === 'navigate') {
    const network = fetch(request)
    // also when the answer comes too late to be shown
    event.waitUntil(
      network
        .then((res) => {
          if (res.status !== 200 || !isHtml(res)) return
          const copy = res.clone()
          return caches.open(CACHE).then((cache) => cache.put('/index.html', copy))
        })
        .catch(() => {}),
    )
    event.respondWith(openPage(network))
    return
  }

  event.respondWith(openFile(request, url))
})

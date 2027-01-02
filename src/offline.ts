// Full offline copy of the games. NOTHING is downloaded until a parent presses
// the button in the settings (OfflineStatusRow). From then on this quietly
// downloads EVERY file of the build (listed in /offline-manifest.json, written
// by vite.config.ts) into its own cache, and public/sw.js serves from it. Later
// launches download only the files that changed, by themselves.
//
// Rules this file keeps:
//  - no download without a parent's request (owner ruling 2027-01-02)
//  - the child never sees or feels it: starts late, no errors, no prompts
//  - /index.html is swapped LAST, when everything it needs is already stored,
//    so the cache can always open a working app
//  - it remembers what it has, so a closed app continues where it stopped

export type OfflineStatus = {
  /** 'off' = no parent has asked for the download yet. */
  phase: 'unsupported' | 'off' | 'idle' | 'checking' | 'downloading' | 'paused' | 'ready'
  /** Files stored / files in the current version. */
  done: number
  total: number
  bytesDone: number
  bytesTotal: number
  /** When the last complete version finished downloading (ms). */
  readyAt?: number
}

type FileEntry = [url: string, rev: string, size: number]
type Manifest = { version: string; bytes: number; files: FileEntry[] }
type State = Record<string, string> // url -> rev
type Ready = { version: string; readyAt: number; total: number; bytes: number }

const CACHE = 'assaf-offline-v1' // public/sw.js reads (and never deletes) this cache
const STATE_KEY = '/__offline-state' // lives in the same cache, so both vanish together
const READY_KEY = 'assaf.offline.ready'
const WANTED_KEY = 'assaf.offline.wanted' // '1' once a parent pressed the button
const SHELL = '/index.html'

const START_DELAY = 4_000
const CONCURRENCY = 4
const SAVE_EVERY = 25
const MAX_FAILS_IN_A_ROW = 5
const FILE_TIMEOUT = 60_000
const RETRY_DELAYS = [30_000, 2 * 60_000, 10 * 60_000]
const RECHECK_READY = 10 * 60_000
const RECHECK_INCOMPLETE = 5_000

const supported =
  import.meta.env.PROD && typeof caches !== 'undefined' && typeof navigator !== 'undefined' && 'serviceWorker' in navigator

// Did a parent ask for the download? Remembered on the device.
let wanted = false
try {
  wanted = localStorage.getItem(WANTED_KEY) === '1'
} catch {
  /* private mode etc. — the button asks again next time */
}

// ---- status (the parents' settings row and the check script read it) -------
let status: OfflineStatus = {
  phase: !supported ? 'unsupported' : wanted ? 'idle' : 'off',
  done: 0,
  total: 0,
  bytesDone: 0,
  bytesTotal: 0,
}
const listeners = new Set<() => void>()

declare global {
  interface Window {
    __assafOffline?: OfflineStatus
  }
}

function setStatus(next: Partial<OfflineStatus>) {
  status = { ...status, ...next }
  window.__assafOffline = status
  listeners.forEach((cb) => cb())
}
export function getOfflineStatus(): OfflineStatus {
  return status
}
export function subscribeOfflineStatus(cb: () => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

// ---- what is stored --------------------------------------------------------
function loadReady(): Ready | null {
  try {
    const saved = JSON.parse(localStorage.getItem(READY_KEY) ?? 'null')
    return saved?.version && saved.readyAt ? saved : null
  } catch {
    return null
  }
}
function saveReady(ready: Ready | null) {
  try {
    if (ready) localStorage.setItem(READY_KEY, JSON.stringify(ready))
    else localStorage.removeItem(READY_KEY)
  } catch {
    /* private mode etc. — only the "ready" label is lost */
  }
}

const pathOf = (request: Request) => new URL(request.url).pathname

// The state says which revision of each file we hold, but only the cache itself
// proves the file is there: anything missing from the cache is forgotten.
async function loadState(cache: Cache): Promise<State> {
  let saved: State = {}
  try {
    saved = (await (await cache.match(STATE_KEY))?.json()) ?? {}
  } catch {
    /* unreadable → download again */
  }
  const state: State = {}
  for (const request of await cache.keys()) {
    const url = pathOf(request)
    if (saved[url]) state[url] = saved[url]
  }
  return state
}

let saving: Promise<unknown> = Promise.resolve()
function saveState(cache: Cache, state: State): Promise<unknown> {
  // one write at a time, so an older snapshot never lands on top of a newer one
  const write = () =>
    cache.put(STATE_KEY, new Response(JSON.stringify(state), { headers: { 'Content-Type': 'application/json' } }))
  saving = saving.then(write, write)
  return saving
}

// ---- downloading -----------------------------------------------------------
async function fetchWithTimeout(url: string): Promise<{ res: Response; body: Blob }> {
  const abort = new AbortController()
  const timer = window.setTimeout(() => abort.abort(), FILE_TIMEOUT)
  try {
    const res = await fetch(url, { cache: 'no-store', signal: abort.signal })
    return { res, body: await res.blob() }
  } finally {
    window.clearTimeout(timer)
  }
}

async function download(cache: Cache, [url, rev]: FileEntry, known: Set<string>): Promise<boolean> {
  try {
    // ?offrev= makes the service worker step aside, so this is always the network
    const { res, body } = await fetchWithTimeout(`${url}?offrev=${rev}`)
    const type = res.headers.get('content-type') ?? ''
    if (res.status !== 200) return false
    // the server answers a MISSING file with index.html and status 200
    if (!url.endsWith('.html') && type.startsWith('text/html')) return false
    if (url === SHELL) {
      // mid-deploy the server may still hand out the previous page: keep it only
      // if every script/style it asks for belongs to this version
      const assets = (await body.text()).match(/\/assets\/[^"'\s>]+/g) ?? []
      if (!assets.length || !assets.every((a) => known.has(a))) return false
    }
    // a clean Response: no "?offrev" address and no gzip headers left on it
    await cache.put(url, new Response(body, { headers: { 'Content-Type': type } }))
    return true
  } catch {
    return false
  }
}

// Does the page that is open right now belong to this version? If not, it may
// still open a game chunk of the OLD version, so old files must stay for now.
function pageIsCurrent(known: Set<string>): boolean {
  const entry = document.querySelector<HTMLScriptElement>('script[type="module"][src]')
  return !!entry && known.has(new URL(entry.src).pathname)
}

async function dropOldFiles(cache: Cache, state: State, known: Set<string>) {
  for (const request of await cache.keys()) {
    const url = pathOf(request)
    if (url !== STATE_KEY && !known.has(url)) await cache.delete(request)
  }
  for (const url of Object.keys(state)) if (!known.has(url)) delete state[url]
  await saveState(cache, state)
}

// One full pass. Resolves true when the offline copy is complete.
async function sync(): Promise<boolean> {
  const cache = await caches.open(CACHE)
  const state = await loadState(cache)

  // a "ready" label whose files are gone (iOS cleared the storage) is not ready
  const ready = loadReady()
  if (ready && Object.keys(state).length < ready.total) {
    saveReady(null)
    setStatus({ phase: 'idle', readyAt: undefined, done: 0, bytesDone: 0 })
  }
  if (status.phase !== 'ready') setStatus({ phase: 'checking' })

  const manifest: Manifest = await (await fetch('/offline-manifest.json', { cache: 'no-store' })).json()
  const known = new Set(manifest.files.map(([url]) => url))
  const isStored = ([url, rev]: FileEntry) => state[url] === rev
  const todo = manifest.files.filter((f) => !isStored(f))

  const report = (phase: OfflineStatus['phase'], more: Partial<OfflineStatus> = {}) => {
    const stored = manifest.files.filter(isStored)
    setStatus({
      phase,
      done: stored.length,
      total: manifest.files.length,
      bytesDone: stored.reduce((sum, [, , size]) => sum + size, 0),
      bytesTotal: manifest.bytes,
      ...more,
    })
  }

  if (todo.length) {
    report('downloading')
    let failsInARow = 0
    let unsaved = 0
    const get = async (file: FileEntry) => {
      // one retry per file
      if (!((await download(cache, file, known)) || (await download(cache, file, known)))) {
        failsInARow++
        return
      }
      failsInARow = 0
      state[file[0]] = file[1]
      report('downloading')
      if (++unsaved >= SAVE_EVERY) {
        unsaved = 0
        await saveState(cache, state)
      }
    }

    const queue = todo.filter(([url]) => url !== SHELL)
    const worker = async () => {
      while (queue.length && failsInARow < MAX_FAILS_IN_A_ROW) await get(queue.shift()!)
    }
    await Promise.all(Array.from({ length: CONCURRENCY }, worker))
    await saveState(cache, state)

    // the app shell last: only now can it open everything it points to
    const shell = todo.find(([url]) => url === SHELL)
    if (shell && manifest.files.every((f) => f === shell || isStored(f))) {
      await get(shell)
      await saveState(cache, state)
    }
  }

  if (!manifest.files.every(isStored)) {
    report('paused')
    return false
  }
  if (pageIsCurrent(known)) await dropOldFiles(cache, state, known)

  const readyAt = ready?.version === manifest.version && !todo.length ? ready.readyAt : Date.now()
  saveReady({ version: manifest.version, readyAt, total: manifest.files.length, bytes: manifest.bytes })
  report('ready', { readyAt })
  return true
}

// ---- when to run -----------------------------------------------------------
let running = false
let lastRun = 0
let attempt = 0
let retryTimer = 0

async function run() {
  if (running) return
  running = true
  window.clearTimeout(retryTimer)
  const doneBefore = status.done
  let complete = false
  try {
    complete = await sync()
  } catch {
    // no internet / storage full / anything else: keep what we have
    if (status.phase !== 'ready') setStatus({ phase: 'paused' })
    complete = status.phase === 'ready'
  }
  running = false
  lastRun = Date.now()
  if (complete) {
    attempt = 0
    return
  }
  if (status.done > doneBefore) attempt = 0
  const delay = RETRY_DELAYS[Math.min(attempt++, RETRY_DELAYS.length - 1)]
  // a hidden app waits for visibilitychange instead
  retryTimer = window.setTimeout(() => {
    if (document.visibilityState === 'visible') void run()
  }, delay)
}

function wake() {
  if (document.visibilityState !== 'visible') return
  const wait = status.phase === 'ready' ? RECHECK_READY : RECHECK_INCOMPLETE
  if (lastRun && Date.now() - lastRun >= wait) void run()
}

let begun = false
let cleanup: Promise<unknown> = Promise.resolve()

function begin(delay: number) {
  if (begun) return
  begun = true
  window.setTimeout(() => {
    try {
      navigator.storage?.persist?.().catch(() => {})
    } catch {
      /* best effort */
    }
    window.addEventListener('online', wake)
    document.addEventListener('visibilitychange', wake)
    void cleanup.then(run)
  }, delay)
}

/** Called once from src/pwa.ts, after the page has loaded. */
export function startOffline() {
  if (!supported) return
  if (!wanted) {
    // No parent asked: download nothing. A copy that the first release downloaded
    // by itself is removed, or the service worker would keep serving its old files.
    setStatus({ phase: 'off' })
    saveReady(null)
    cleanup = caches.delete(CACHE).catch(() => {})
    return
  }
  const ready = loadReady()
  setStatus(
    ready
      ? {
          phase: 'ready',
          readyAt: ready.readyAt,
          done: ready.total,
          total: ready.total,
          bytesDone: ready.bytes,
          bytesTotal: ready.bytes,
        }
      : {},
  )
  begin(START_DELAY)
}

/** The parents' button: download now, and keep the copy updated from now on. */
export function requestOffline() {
  if (!supported || wanted) return
  wanted = true
  try {
    localStorage.setItem(WANTED_KEY, '1')
  } catch {
    /* not remembered: this launch still downloads */
  }
  setStatus({ phase: 'checking' })
  begin(0)
}

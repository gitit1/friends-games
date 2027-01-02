#!/usr/bin/env node
// Proves that nothing is downloaded until a parent asks for it in the settings,
// and that after that ONE request the whole app works with no network.
//
// Serves dist/ with `vite preview` on port 6202, presses the parents' button in
// a real browser (Chromium and WebKit, the iPhone's engine), lets the app
// download itself, then KILLS the server and checks the shell, every file,
// voice playback, fonts and games.
//
// Usage: npm run build && npm run check:offline
//   --build         run the build first
//   --shots <dir>   also save pictures of the parents' settings row to <dir>
//   --browser <b>   only chromium or only webkit
// Env PLAYWRIGHT_DIR: where the playwright package is (it is not a dependency
// of this repo). Exit 0 = nothing failed. SKIP = this browser build cannot test
// it (said loudly in the table, never counted as a pass).

import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeOfflineManifest } from '../vite.config.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DIST = path.join(ROOT, 'dist')
const VITE = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js')
const PORT = 6202
const ORIGIN = `http://localhost:${PORT}`
const PLAYWRIGHT_DIR =
  process.env.PLAYWRIGHT_DIR || 'C:/Users/gitit/Git/Workplace/Games/assaf-friends-games/node_modules/playwright'

const VOICE = '/voice/he/num-7.mp3'
// one or two from several categories: art sprites, voice, a lazy 3D chunk, …
const GAMES = ['memory', 'lettertalk', 'band', 'bowling', 'hole', 'encount']

const args = process.argv.slice(2)
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)

// ---- the server ------------------------------------------------------------
let server = null

const portAnswers = () =>
  new Promise((resolve) => {
    const socket = net.connect(PORT, 'localhost')
    socket.once('connect', () => (socket.destroy(), resolve(true)))
    socket.once('error', () => resolve(false))
  })
async function waitForPort(open) {
  for (let i = 0; i < 100; i++) {
    if ((await portAnswers()) === open) return
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`port ${PORT} is ${open ? 'not answering' : 'still in use'}`)
}
async function startServer() {
  await waitForPort(false)
  // node directly (not npx), so kill() reaches the server itself on Windows too
  server = spawn(process.execPath, [VITE, 'preview', '--port', String(PORT), '--strictPort'], { cwd: ROOT, stdio: 'ignore' })
  await waitForPort(true)
}
async function stopServer() {
  if (!server) return
  server.kill()
  server = null
  await waitForPort(false)
}

// ---- results ---------------------------------------------------------------
const results = []
class Skip extends Error {}
async function check(browser, name, fn) {
  let result = 'PASS'
  let detail = ''
  try {
    detail = (await fn()) ?? ''
  } catch (e) {
    result = e instanceof Skip ? 'SKIP' : 'FAIL'
    detail = String(e?.message ?? e).split('\n')[0]
  }
  results.push({ browser, name, result, detail })
  console.log(`  ${result}  ${name}${detail ? `  (${detail})` : ''}`)
  return result === 'PASS'
}
function assert(condition, message) {
  if (!condition) throw new Error(message)
}

// Collects what went wrong in the page between two points.
function watch(page) {
  const problems = []
  // the downloader asks the real network on purpose; offline that must fail quietly
  const onPurpose = (url) => url.includes('offrev=') || url.endsWith('/offline-manifest.json')
  const sameOrigin = (url) => url.startsWith(ORIGIN) && !onPurpose(url)
  page.on('pageerror', (e) => problems.push(`page error: ${e.message}`))
  page.on('requestfailed', (r) => {
    // leaving a game stops its voice clip; a cancelled clip is not a failure
    const cancelled = r.resourceType() === 'media' && /abort|cancel/i.test(r.failure()?.errorText ?? '')
    if (sameOrigin(r.url()) && !cancelled) problems.push(`failed: ${r.url()} ${r.failure()?.errorText}`)
  })
  page.on('response', (r) => {
    if (sameOrigin(r.url()) && r.status() >= 400) problems.push(`${r.status()}: ${r.url()}`)
  })
  return {
    reset: () => void (problems.length = 0),
    verify: () => assert(!problems.length, `${problems.length} problem(s), first: ${problems[0]}`),
  }
}

const waitReady = (page, version) =>
  page.waitForFunction(
    (v) =>
      window.__assafOffline?.phase === 'ready' &&
      JSON.parse(localStorage.getItem('assaf.offline.ready') ?? '{}').version === v,
    version,
    { timeout: 5 * 60_000, polling: 100 },
  )

async function audioReachesServer(load) {
  let reached = false
  const spy = http.createServer((req, res) => {
    if (req.url === VOICE) reached = true
    res.writeHead(404).end()
  })
  await new Promise((r) => spy.listen(PORT, r))
  await load()
  spy.closeAllConnections()
  await new Promise((r) => spy.close(r))
  return reached
}

// ---- the run, per browser --------------------------------------------------
async function runBrowser(type) {
  const name = type.name()
  console.log(`\n${name}`)
  const manifest = JSON.parse(readFileSync(path.join(DIST, 'offline-manifest.json'), 'utf8'))
  const total = manifest.files.length
  const voiceFile = path.join(DIST, VOICE)
  const voiceSize = readFileSync(voiceFile).length

  await startServer()
  // A browser profile on disk, like an installed app, so the browser can be closed
  // and opened again. (In a private context WebKit keeps the caches in memory only
  // and empties them when the page is left.) Keep its path short: WebKit nests deep
  // folders in it, and past 260 characters Windows silently stores nothing.
  const profile = mkdtempSync(path.join(os.tmpdir(), 'check-offline-'))
  let context, page, watcher
  let downloads = []
  const openBrowser = async () => {
    context = await type.launchPersistentContext(profile, { viewport: { width: 393, height: 852 }, locale: 'he-IL' })
    page = await context.newPage()
    watcher = watch(page)
    page.on('request', (r) => r.url().includes('offrev=') && downloads.push(new URL(r.url()).pathname))
  }
  await openBrowser()
  try {

    const quiet = await check(name, 'nothing is downloaded until a parent asks', async () => {
      await page.goto(`${ORIGIN}/`)
      // a copy that the first release downloaded by itself must be removed too
      await page.evaluate(async () => {
        const cache = await caches.open('assaf-offline-v1')
        await cache.put('/leftover', new Response('x'))
        localStorage.setItem('assaf.offline.ready', JSON.stringify({ version: 'old', readyAt: 1, total: 1, bytes: 1 }))
      })
      await page.reload()
      await page.waitForTimeout(8000) // the first release started by itself 4 s after the page loaded
      const got = await page.evaluate(async () => ({
        phase: window.__assafOffline?.phase,
        copy: await caches.has('assaf-offline-v1'),
        label: localStorage.getItem('assaf.offline.ready'),
      }))
      assert(!downloads.length, `${downloads.length} files were downloaded without a request`)
      assert(got.phase === 'off' && !got.copy && !got.label, JSON.stringify(got))
      return '0 downloads in 8s, the old self-downloaded copy was removed'
    })
    if (!quiet) return

    const ready = await check(name, 'one request by a parent downloads everything', async () => {
      const start = Date.now()
      await page.locator('.settings-gear').click()
      await page.locator('.offline-status button').click()
      await page.waitForFunction(() => (window.__assafOffline?.done ?? 0) >= 200, null, { timeout: 120_000, polling: 20 })
      const closedAt = await page.evaluate(() => window.__assafOffline.done)
      await page.reload() // the app was closed in the middle…
      await waitReady(page, manifest.version)
      const seconds = ((Date.now() - start) / 1000).toFixed(1)
      const s = await page.evaluate(() => window.__assafOffline)
      assert(s.done === total && s.total === total, `${s.done}/${s.total}, expected ${total}`)
      // …and continued: at most one unsaved batch + the files in flight again
      assert(downloads.length <= total + 40, `${downloads.length} downloads for ${total} files: it started over`)
      return `${s.done}/${s.total} files, ${(s.bytesDone / 1e6).toFixed(1)} MB in ${seconds}s, closed at ${closedAt} and resumed`
    })
    if (!ready) return

    await stopServer()
    watcher.reset()

    const online = await page.evaluate(() => fetch('/favicon.svg?offrev=probe').then(() => true, () => false))
    await check(name, 'the server is really gone', async () => assert(!online, 'the network still answers'))

    // like tapping the icon the next day: nothing is left in memory, only on disk
    await check(name, 'the app opens after the browser was closed', async () => {
      await context.close()
      await openBrowser()
      await page.goto(`${ORIGIN}/`)
      await page.locator('.settings-gear').waitFor({ state: 'visible', timeout: 15_000 })
      await page.waitForLoadState('load')
      watcher.verify()
    })

    await check(name, 'every file of the manifest', async () => {
      const bad = await page.evaluate(async (files) => {
        const bad = []
        for (const [url, , size] of files) {
          try {
            const res = await fetch(url)
            const html = (res.headers.get('content-type') ?? '').startsWith('text/html')
            const length = (await res.arrayBuffer()).byteLength
            if (res.status !== 200 || length !== size || html !== url.endsWith('.html')) bad.push(`${url} ${res.status}`)
          } catch (e) {
            bad.push(`${url} ${e.message}`)
          }
        }
        return bad
      }, manifest.files)
      assert(!bad.length, `${total - bad.length}/${total}, first bad: ${bad[0]}`)
      return `${total}/${total}`
    })

    await check(name, 'partial (Range) requests', async () => {
      const last = voiceSize - 1
      const cases = [
        ['bytes=0-1', 206, `bytes 0-1/${voiceSize}`, 2],
        ['bytes=100-', 206, `bytes 100-${last}/${voiceSize}`, voiceSize - 100],
        ['bytes=-50', 206, `bytes ${voiceSize - 50}-${last}/${voiceSize}`, 50],
        [`bytes=${voiceSize}-`, 416, `bytes */${voiceSize}`, 0],
      ]
      for (const [range, status, contentRange, length] of cases) {
        const got = await page.evaluate(
          async ([url, range]) => {
            const full = new Uint8Array(await (await fetch(url)).arrayBuffer())
            const res = await fetch(url, { headers: { Range: range } })
            const part = new Uint8Array(await res.arrayBuffer())
            const from = Number(/^bytes (\d+)/.exec(res.headers.get('content-range') ?? '')?.[1] ?? 0)
            if (!part.every((byte, i) => byte === full[from + i])) return ['wrong bytes']
            return [res.status, res.headers.get('content-range'), part.length]
          },
          [VOICE, range],
        )
        assert(got.join() === [status, contentRange, length].join(), `${range} gave ${got.join(' ')}`)
      }
      return cases.map(([range]) => range).join(', ')
    })

    await check(name, 'a voice clip loads in <audio>', async () => {
      const load = () =>
        page.evaluate(
          (url) =>
            new Promise((resolve) => {
              const audio = new Audio(url)
              audio.oncanplaythrough = () => resolve({ duration: audio.duration })
              audio.onerror = () => resolve({ error: `media error ${audio.error?.code}` })
              setTimeout(() => resolve({ error: `no canplaythrough, readyState ${audio.readyState}` }), 15_000)
              audio.preload = 'auto'
              audio.load()
            }),
          VOICE,
        )
      const got = await load()
      if (got.duration > 0) return `${got.duration.toFixed(2)}s`
      // Our worker never asks the network for a stored clip. So if <audio> reaches
      // the server now, this browser build plays media past the service worker.
      // (Playwright's WebKit for Windows does; Safari on a real iPhone must be tried by hand.)
      if (await audioReachesServer(load)) {
        throw new Skip('NOT TESTED: in this browser build <audio> goes around every service worker')
      }
      throw new Error(got.error ?? `duration ${got.duration}`)
    })

    await check(name, 'fonts', async () => {
      const got = await page.evaluate(async () => {
        const out = {}
        for (const family of ['Heebo', 'Fredoka']) {
          const faces = await document.fonts.load(`16px ${family}`, 'אa')
          out[family] =
            faces.length === 2 && faces.every((f) => f.status === 'loaded') && document.fonts.check(`16px ${family}`, 'אa')
        }
        out.body = getComputedStyle(document.body).fontFamily
        return out
      })
      assert(got.Heebo && got.Fredoka && got.body.includes('Heebo'), JSON.stringify(got))
    })

    for (const game of GAMES) {
      await check(name, `game: ${game}`, async () => {
        watcher.reset()
        await page.goto(`${ORIGIN}/#/game/${game}`)
        await page.locator('.game-screen').first().waitFor({ state: 'visible', timeout: 15_000 })
        await page.waitForTimeout(1500)
        const broken = await page.evaluate(
          () => [...document.images].filter((i) => i.complete && !i.naturalWidth).map((i) => i.src),
        )
        assert(!broken.length, `broken picture ${broken[0]}`)
        watcher.verify()
      })
    }

    await check(name, 'a network that never answers', async () => {
      const sockets = new Set()
      const silent = net.createServer((s) => {
        sockets.add(s)
        s.on('error', () => {})
      })
      await new Promise((r) => silent.listen(PORT, r))
      try {
        const start = Date.now()
        await page.goto('about:blank')
        await page.goto(`${ORIGIN}/`, { waitUntil: 'commit' })
        await page.locator('.settings-gear').waitFor({ state: 'visible', timeout: 15_000 })
        return `opened after ${((Date.now() - start) / 1000).toFixed(1)}s`
      } finally {
        sockets.forEach((s) => s.destroy())
        await new Promise((r) => silent.close(r))
      }
    })

    await check(name, 'an update downloads only the changed file', async () => {
      const original = readFileSync(voiceFile)
      try {
        writeFileSync(voiceFile, Buffer.concat([original, Buffer.alloc(64)]))
        const next = writeOfflineManifest(DIST)
        await startServer()
        downloads = []
        await page.goto('about:blank')
        await page.goto(`${ORIGIN}/`)
        await waitReady(page, next.version)
        assert(downloads.join() === VOICE, `downloaded ${downloads.length}: ${downloads.slice(0, 3)}`)
        await stopServer()
        const size = await page.evaluate((url) => fetch(url).then((r) => r.arrayBuffer()).then((b) => b.byteLength), VOICE)
        assert(size === original.length + 64, 'the old clip is still served')
        return `1 download: ${VOICE}`
      } finally {
        writeFileSync(voiceFile, original)
        writeOfflineManifest(DIST)
      }
    })

    if (option('--shots')) await takeShots(type, path.resolve(option('--shots')))
  } finally {
    await context.close()
    await stopServer()
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

// The parents' settings row, in Hebrew: before the request, while downloading and when ready.
async function takeShots(type, dir) {
  const name = type.name()
  mkdirSync(dir, { recursive: true })
  await startServer()
  const browser = await type.launch()
  // a picture that times out must not leave this browser open behind the next check
  const closeBrowser = setTimeout(() => browser.close().catch(() => {}), 12 * 60_000)
  for (const colorScheme of ['light', 'dark']) {
    const context = await browser.newContext({
      viewport: { width: 393, height: 852 },
      deviceScaleFactor: 2,
      locale: 'he-IL',
      colorScheme,
    })
    const page = await context.newPage()
    let slow = true
    await page.route(/offrev=/, async (route) => {
      if (slow) await new Promise((r) => setTimeout(r, 40))
      await route.continue().catch(() => {})
    })
    const shoot = async (phase) => {
      await page.locator('.offline-status').waitFor()
      await page.locator('.settings-card').evaluate((card) => card.scrollTo(0, card.scrollHeight))
      await page.screenshot({ path: path.join(dir, `${name}-${colorScheme}-${phase}.png`) })
    }
    await page.goto(`${ORIGIN}/`)
    await page.locator('.settings-gear').click()
    await shoot('off')
    await page.locator('.offline-status button').click()
    await page.waitForFunction(() => window.__assafOffline.done >= 300, null, { timeout: 120_000 })
    await shoot('downloading')
    slow = false
    await page.waitForFunction(() => window.__assafOffline.phase === 'ready', null, { timeout: 300_000 })
    await shoot('ready')
    await context.close()
  }
  clearTimeout(closeBrowser)
  await browser.close()
  console.log(`  pictures saved to ${dir}`)
}

// ---- main ------------------------------------------------------------------
if (args.includes('--build')) execFileSync('npm run build', { cwd: ROOT, stdio: 'inherit', shell: true })
if (!existsSync(path.join(DIST, 'offline-manifest.json'))) {
  console.error('dist/offline-manifest.json is missing. Run "npm run build" first (or pass --build).')
  process.exit(1)
}
let playwright
try {
  playwright = createRequire(import.meta.url)(PLAYWRIGHT_DIR)
} catch {
  console.error(`Playwright was not found at ${PLAYWRIGHT_DIR}.\nSet PLAYWRIGHT_DIR to an installed "playwright" package folder.`)
  process.exit(1)
}
process.on('exit', () => server?.kill())
process.on('SIGINT', () => process.exit(130))

for (const name of ['chromium', 'webkit']) {
  if (option('--browser') && option('--browser') !== name) continue
  try {
    await runBrowser(playwright[name])
  } catch (e) {
    await check(name, 'the check itself', () => Promise.reject(e))
  }
}

console.log('\nbrowser   result  check')
for (const r of results) {
  console.log(`${r.browser.padEnd(9)} ${r.result}    ${r.name}${r.detail ? ` — ${r.detail}` : ''}`)
}
const count = (result) => results.filter((r) => r.result === result).length
console.log(`\n${count('PASS')} passed, ${count('FAIL')} failed, ${count('SKIP')} could not be tested here`)
process.exit(count('FAIL') || !count('PASS') ? 1 : 0)

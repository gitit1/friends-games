import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

// Files of the build that are NOT part of the offline copy of the games. The
// adults' page (/about/) has its own network-first rule in public/sw.js.
function skipOffline(rel: string) {
  return (
    rel === 'sw.js' ||
    rel === 'offline-manifest.json' ||
    rel === 'voicetest.html' ||
    rel.startsWith('about/') ||
    /(\.md|\.map|\.gitkeep)$/.test(rel)
  )
}

// Writes <dist>/offline-manifest.json: every file the games need, each with a
// short content hash, so src/offline.ts can download them all once and later
// fetch only what changed. Exported for scripts/check-offline.mjs.
export function writeOfflineManifest(dist: string) {
  const sha1 = (data: string | Buffer) => createHash('sha1').update(data).digest('hex')
  const rels = readdirSync(dist, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(dist, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .filter((rel) => !skipOffline(rel))
    .sort()
  const files = rels.map((rel): [string, string, number] => {
    const data = readFileSync(path.join(dist, rel))
    // let URL do the encoding, so the keys match what the browser requests
    const url = new URL('http://x/')
    url.pathname = rel.replaceAll('%', '%25')
    return [url.pathname, sha1(data).slice(0, 12), data.length]
  })
  const manifest = {
    version: sha1(files.map(([url, rev]) => `${url} ${rev}\n`).join('')),
    bytes: files.reduce((sum, [, , size]) => sum + size, 0),
    files,
  }
  writeFileSync(path.join(dist, 'offline-manifest.json'), JSON.stringify(manifest))
  return manifest
}

function offlineManifest(): Plugin {
  let dist = ''
  return {
    name: 'offline-manifest',
    apply: 'build',
    configResolved(config) {
      dist = path.resolve(config.root, config.build.outDir)
    },
    closeBundle() {
      // closeBundle also runs after a failed build — then there is no app to list
      if (!existsSync(path.join(dist, 'index.html'))) return
      const { files, bytes } = writeOfflineManifest(dist)
      console.log(`offline-manifest.json: ${files.length} files, ${(bytes / 1e6).toFixed(1)} MB`)
    },
  }
}

export default defineConfig({
  plugins: [react(), offlineManifest()],
  // Registered port for this project (global dev-ports registry). 5173/5174 are
  // banned repo-wide; strictPort makes a collision fail loudly instead of
  // silently hopping to another project's port.
  server: {
    port: 5199,
    strictPort: true,
  },
  preview: {
    port: 5199,
    strictPort: true,
  },
})

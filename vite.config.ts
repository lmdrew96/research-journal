import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'
import { cloudflare } from '@cloudflare/vite-plugin'
import type { Plugin } from 'vite'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'

function anthropicProxy(): Plugin {
  let apiKey = ''

  return {
    name: 'anthropic-proxy',
    configResolved(config) {
      const env = loadEnv(config.mode, config.root, '')
      apiKey = env.ANTHROPIC_API_KEY || ''
    },
    configureServer(server) {
      server.middlewares.use('/api/anthropic', async (req, res) => {
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', async () => {
          try {
            const body = Buffer.concat(chunks).toString()
            const targetPath = (req.url || '').replace(/^\//, '')
            const url = `https://api.anthropic.com/v1/${targetPath}`

            const response = await fetch(url, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-api-key': apiKey,
                'anthropic-version': '2023-06-01',
              },
              body,
            })

            const responseBody = await response.text()
            res.writeHead(response.status, { 'content-type': 'application/json' })
            res.end(responseBody)
          } catch (err) {
            res.writeHead(500, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: String(err) }))
          }
        })
      })
    },
  }
}

// Vercel sets VERCEL=1 for its builds (and `vercel dev`). Until the move to
// Cloudflare is finished, Vercel must keep getting the plain dist/ layout it
// deploys, so the Workers plugin only runs everywhere else: local dev, where
// it serves api/ in workerd, and Workers Builds.
const ON_VERCEL = Boolean(process.env.VERCEL)

// The deploy's commit, baked into the bundle. The server reports the same
// value (api/version.ts on Vercel, worker/index.ts on Workers), so a tab
// opened before a deploy can tell it is stale. Local builds have no SHA and
// report 'dev', which turns the check off.
//
// Only a value shaped like a commit counts: Workers Builds has handed over the
// branch name ("main") in WORKERS_CI_COMMIT_SHA, and a constant "version"
// silently disables the stale-tab check. On Workers Builds, git is the fallback.
const isSha = (v: string | undefined): v is string => /^[0-9a-f]{7,40}$/.test(v ?? '')
const gitSha = (): string | undefined => {
  try {
    return execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim()
  } catch {
    return undefined
  }
}
const APP_VERSION =
  [
    process.env.VERCEL_GIT_COMMIT_SHA,
    process.env.WORKERS_CI_COMMIT_SHA,
    process.env.WORKERS_CI ? gitSha() : undefined,
  ].find(isSha)?.slice(0, 7) ?? 'dev'

// The human version (package.json), shown at the foot of the sidebar and
// matched to CHANGELOG.md by scripts/check-changelog.mts.
const APP_SEMVER: string = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version

// https://vite.dev/config/
export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(APP_VERSION),
    __APP_SEMVER__: JSON.stringify(APP_SEMVER),
  },
  plugins: [
    react(),
    // Under the Workers plugin the Worker serves /api/anthropic itself (with
    // the sign-in check), so the Vite-only stand-in is for `vercel dev` alone.
    ...(ON_VERCEL ? [anthropicProxy()] : [cloudflare()]),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['favicon.ico', 'apple-touch-icon.png'],
      manifest: {
        name: 'ThreadNotes',
        short_name: 'ThreadNotes',
        description: 'A personal research journal — questions, literature, and the notes between them.',
        theme_color: '#1C2925',
        background_color: '#1C2925',
        display: 'standalone',
        orientation: 'portrait-primary',
        scope: '/',
        start_url: '/',
        icons: [
          { src: 'pwa-192x192.png', sizes: '192x192', type: 'image/png' },
          { src: 'pwa-512x512.png', sizes: '512x512', type: 'image/png' },
          {
            src: 'pwa-maskable-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2}'],
        // The SPA fallback must not swallow serverless routes — without this,
        // an offline /api/* or /mcp/* request is answered with index.html.
        navigateFallback: 'index.html',
        navigateFallbackDenylist: [/^\/api\//, /^\/mcp\//],
        runtimeCaching: [
          {
            // User data: prefer the network, fall back to the last good copy
            // so the library and journal stay readable offline.
            urlPattern: ({ url }) => url.pathname === '/api/data',
            handler: 'NetworkFirst',
            options: {
              cacheName: 'threadnotes-data',
              networkTimeoutSeconds: 5,
              expiration: { maxEntries: 8, maxAgeSeconds: 60 * 60 * 24 * 7 },
              cacheableResponse: { statuses: [200] },
            },
          },
        ],
      },
    }),
  ],
})

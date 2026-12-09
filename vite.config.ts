import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'
import { cloudflare } from '@cloudflare/vite-plugin'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'

// The deploy's commit, baked into the bundle. The server reports the same
// value (worker/index.ts), so a tab opened before a deploy can tell it is
// stale. Local builds have no SHA and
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
    // Serves api/ and mcp/ through worker/index.ts in workerd, in dev and in
    // the Workers build.
    cloudflare(),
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

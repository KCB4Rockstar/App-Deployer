import {defineConfig} from 'vite'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'
import {fileURLToPath, URL} from 'node:url'

// The API is proxied so the session cookie stays first-party (same origin as the page).
const api = process.env.API_URL ?? 'http://127.0.0.1:4100'

export default defineConfig({
  plugins: [vue(), tailwindcss()],
  resolve: {alias: {'@': fileURLToPath(new URL('./src', import.meta.url))}},
  server: {
    // Fixed ports, not Vite's default 5173: App Deployer runs next to other dev servers (VEC Deploy uses 5173/4000/4001),
    // and drifting to another port would break WEB_ORIGIN and send the browser to the wrong app.
    port: 5190,
    strictPort: true,
    proxy: {'/api': api, '/trpc': api},
  },
})

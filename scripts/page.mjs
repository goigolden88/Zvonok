/**
 * Сборка тестовой страницы в `dist/page`. Адрес сервера — из `ZVONOK_URL`
 * (выкладка берёт его у только что выложенного Воркера); нет — страница
 * честно скажет, что сервера ещё нет.
 */

import { build } from 'esbuild'
import { cp, rm } from 'node:fs/promises'

const server = (process.env.ZVONOK_URL ?? '').replace(/\/$/, '')
const out = 'dist/page'

await rm(out, { recursive: true, force: true })
await build({
  // Каждый файл — целиком сам по себе: service worker без внешних кусков.
  entryPoints: ['test-page/page.ts', 'test-page/sw.ts'],
  outdir: out,
  bundle: true,
  format: 'iife',
  target: 'es2022',
  define: { __SERVER__: JSON.stringify(server) },
})
for (const file of ['index.html', 'style.css', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png']) {
  await cp(`test-page/${file}`, `${out}/${file}`)
}
console.log(`Страница — ${out}, сервер — ${server || 'не задан'}`)

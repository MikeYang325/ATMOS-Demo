import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import express from 'express'
import { createApp } from './app.js'

const { app, close } = createApp()
const dev = process.argv.includes('--dev')
if (dev) {
  const { createServer } = await import('vite')
  const vite = await createServer({ server: { middlewareMode: true, ws: false } })
  app.use(vite.middlewares)
} else {
  const dist = resolve('dist')
  if (!existsSync(resolve(dist, 'index.html'))) throw new Error('Run npm run build before starting the server.')
  app.use(express.static(dist, { index: false }))
  app.get('/', (req, res) => res.sendFile(resolve(dist, 'index.html')))
}
app.get('/healthz', (req, res) => res.json({ ok: true }))

const host = process.env.HOST || '127.0.0.1'
const port = Number(process.env.PORT || 4173)
const server = app.listen(port, host, () => console.log(`Forma listening on http://${host}:${port}`))
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => server.close(() => { close(); process.exit(0) }))
}

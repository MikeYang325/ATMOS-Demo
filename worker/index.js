import { createServer } from 'node:http'
import { httpServerHandler } from 'cloudflare:node'
import { env } from 'cloudflare:workers'
import { createApi } from '../server/api.js'
import { d1Store } from './d1.js'

const api = createApi(env, d1Store(env.DB), {
  clientIp: req => req.get('CF-Connecting-IP'),
})
api.get('/healthz', (_req, res) => res.set('Cache-Control', 'no-store').json({ ok: true }))
export default httpServerHandler(createServer(api))

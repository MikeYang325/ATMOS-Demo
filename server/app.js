import { database } from './database.js'
import { createApi } from './api.js'

export function createApp(env = process.env, options = {}) {
  const store = database(env.DATABASE_PATH || './data/forma.sqlite')
  return { app: createApi(env, store, options), close: store.close, store }
}

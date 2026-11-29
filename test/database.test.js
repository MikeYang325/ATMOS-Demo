import assert from 'node:assert/strict'
import test from 'node:test'
import { database } from '../server/database.js'

test('SQLite has no hidden per-visitor project cap or per-project version cap', () => {
  const store = database(':memory:')
  try {
    const projects = []
    for (let index = 0; index < 21; index++) {
      projects.push(store.create(crypto.randomUUID(), 'unlimited-visitor', `项目 ${index + 1}`))
    }
    assert.equal(store.list('unlimited-visitor').length, 21)

    let current = projects[0]
    for (let index = 1; index <= 61; index++) {
      current = store.save(current, `版本 ${index}`, {
        html: `<main>版本 ${index}</main>`, model: 'fixture-model', provider: 'fixture',
      })
    }
    assert.equal(store.detail(current).versions.length, 61)
  } finally {
    store.close()
  }
})

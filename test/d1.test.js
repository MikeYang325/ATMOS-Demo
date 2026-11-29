import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { d1Store } from '../worker/d1.js'

function sqliteD1(t) {
  const sqlite = new DatabaseSync(':memory:')
  for (const migration of ['0001_workbench', '0002_content', '0003_model_cooldowns', '0004_version_payloads', '0005_generation_diagnostics']) {
    sqlite.exec(readFileSync(new URL(`../migrations/${migration}.sql`, import.meta.url), 'utf8'))
  }
  t.after(() => sqlite.close())
  return {
    prepare(text) {
      const command = sqlite.prepare(text)
      function statement(args = []) {
        return {
          bind: (...params) => statement(params),
          first: async () => command.get(...args) ?? null,
          all: async () => ({ results: command.all(...args), meta: { changes: sqlite.prepare('SELECT changes() AS n').get().n } }),
          run: async () => ({ meta: { changes: command.run(...args).changes } }),
        }
      }
      return statement()
    },
    async batch(statements) {
      sqlite.exec('BEGIN IMMEDIATE')
      try {
        const result = []
        for (const statement of statements) result.push(await statement.all())
        sqlite.exec('COMMIT')
        return result
      } catch (error) {
        sqlite.exec('ROLLBACK')
        throw error
      }
    },
  }
}

test('D1 preserves the latest cooldown deadline and expires it', async t => {
  const store = d1Store(sqliteD1(t))
  await store.coolModel('first', 300)
  await store.coolModel('first', 200)
  assert.deepEqual((await store.modelCooldowns(250)).map(row => row.route), ['first'])
  assert.deepEqual(await store.modelCooldowns(300), [])
})

test('D1 SQL enforces generation leases, version consistency and model budget', async t => {
  const store = d1Store(sqliteD1(t))
  const project = await store.create(crypto.randomUUID(), 'visitor', '未命名应用')
  const other = await store.create(crypto.randomUUID(), 'visitor', '未命名应用')
  const html = text => ({ html: text, model: 'fixture-model', provider: 'fixture' })
  const lease = await store.acquire(project, 1, 30000)

  await assert.rejects(store.acquire(project, 1, 30000), { code: 'project_busy' })
  await assert.rejects(store.acquire(other, 1, 30000), { code: 'service_busy' })
  await assert.rejects(store.save(project, 'expired', html('expired'), 'wrong-token'), { code: 'generation_expired' })
  const v1 = await store.save(project, 'first', html('first'), lease.token)
  await assert.rejects(store.save(project, 'outdated', html('outdated'), lease.token), { code: 'version_conflict' })
  await lease.release()

  const third = await store.create(crypto.randomUUID(), 'visitor', '未命名应用')
  const parallelFirst = await store.acquire(v1, 2, 30000)
  const parallelSecond = await store.acquire(other, 2, 30000)
  await assert.rejects(store.acquire(third, 2, 30000), { code: 'service_busy' })
  await parallelFirst.release()
  await parallelSecond.release()

  const second = await store.acquire(v1, 1, 30000)
  const v2 = await store.save(v1, 'second', html('second'), second.token)
  const initial = await store.version(v1.id, v1.head)
  await assert.rejects(store.rollback(v2, initial, v2.head), { code: 'project_busy' })
  await second.release()
  const v3 = await store.rollback(v2, initial, v2.head)
  assert.equal((await store.detail(v3)).active.html, 'first')
  assert.equal((await store.detail(v3)).versions.length, 3)
  assert.deepEqual((await store.history(v3.id, v3.head)).filter(item => item.role === 'user').map(item => item.content), ['first'])

  const attempts = await Promise.allSettled([store.charge(1, 1), store.charge(1, 1)])
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(attempts.find(result => result.status === 'rejected').reason.code, 'budget_exhausted')
})

test('D1 persists conversation-only turns before a first version and keeps them in history', async t => {
  const store = d1Store(sqliteD1(t))
  const project = await store.create(crypto.randomUUID(), 'visitor', '未命名应用')
  const lease = await store.acquire(project, 1, 30000)
  const updated = await store.saveConversation(project, '你好', '你好！你想先聊什么，或想让我帮你做什么？', lease.token)
  await lease.release()

  const detail = await store.detail(updated)
  assert.equal(detail.project.head, null)
  assert.deepEqual(detail.messages.map(message => [message.role, message.content]), [
    ['user', '你好'],
    ['assistant', '你好！你想先聊什么，或想让我帮你做什么？'],
  ])
  assert.equal((await store.list('visitor'))[0].has_messages, 1)
  assert.deepEqual((await store.history(project.id, null)).map(message => ({ role: message.role, content: message.content })), [
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '你好！你想先聊什么，或想让我帮你做什么？' },
  ])

  const nextLease = await store.acquire(updated, 1, 30000)
  const versioned = await store.save(updated, '做一个分类待办清单', {
    html: '<main>待办</main>', model: 'fixture-model', provider: 'fixture',
  }, nextLease.token)
  await nextLease.release()
  assert.deepEqual((await store.history(versioned.id, versioned.head)).slice(0, 2).map(message => message.content), [
    '你好', '你好！你想先聊什么，或想让我帮你做什么？',
  ])
})

test('D1 records a generation trace that links user request, model attempts and final status', async t => {
  const store = d1Store(sqliteD1(t))
  const id = crypto.randomUUID()
  await store.startRun({ id, projectId: 'project-1', visitor: 'visitor-1', prompt: 'PROMPT_PRIVATE', mode: 'balanced' })
  await store.updateRun(id, {
    kind: 'app', task: 'build_complex', reason: '交付可操作系统', classifierModel: 'claude-opus-5-5',
    classifierProvider: 'model91', model: 'claude-sonnet-5-5', provider: 'model91',
  })
  const attemptId = crypto.randomUUID()
  await store.startAttempt({ id: attemptId, runId: id, stage: 'generation', attemptNo: 1, provider: 'model91', model: 'claude-sonnet-5-5', requestExcerpt: '{"messages":[{"role":"user","content":"PROMPT_PRIVATE"}]}' })
  await store.finishAttempt(attemptId, {
    status: 'failed', upstreamStatus: 200, responseId: 'resp-123', finishReason: 'stop',
    inputTokens: 512, outputTokens: 0, durationMs: 42000, errorCode: 'upstream_empty',
    errorMessage: '模型没有返回正文。', responseExcerpt: '{"choices":[{"message":{"content":""}}]}',
  })
  await store.updateRun(id, { status: 'failed', errorCode: 'upstream_empty', durationMs: 42100, finishedAt: Date.now() })
  const record = await store.diagnosticRun(id)
  assert.equal(record.prompt, 'PROMPT_PRIVATE')
  assert.equal(record.classifier_model, 'claude-opus-5-5')
  assert.equal(record.model, 'claude-sonnet-5-5')
  assert.equal(record.status, 'failed')
  assert.equal(record.attempts[0].upstream_status, 200)
  assert.match(record.attempts[0].request_excerpt, /PROMPT_PRIVATE/)
  assert.equal(record.attempts[0].output_tokens, 0)
  assert.match(record.attempts[0].response_excerpt, /content/)
})

test('D1 marks abandoned diagnostic runs as interrupted instead of running forever', async t => {
  const db = sqliteD1(t)
  const store = d1Store(db)
  const id = crypto.randomUUID()
  const attemptId = crypto.randomUUID()
  await store.startRun({ id, projectId: 'project-1', visitor: 'visitor-1', prompt: '测试中断', mode: 'balanced' })
  await store.startAttempt({ id: attemptId, runId: id, stage: 'generation', attemptNo: 1, provider: 'fixture', model: 'fixture' })
  const old = Date.now() - 16 * 60 * 1000
  await db.prepare('UPDATE generation_runs SET started_at = ? WHERE id = ?').bind(old, id).run()
  await db.prepare('UPDATE generation_attempts SET started_at = ? WHERE id = ?').bind(old, attemptId).run()
  const list = await store.diagnosticRuns({ status: 'failed' })
  assert.equal(list.runs.find(run => run.id === id)?.error_code, 'run_interrupted')
  const detail = await store.diagnosticRun(id)
  assert.equal(detail.status, 'failed')
  assert.equal(detail.attempts[0].status, 'failed')
  assert.equal(detail.attempts[0].error_code, 'run_interrupted')
})

test('D1 closes a stalled generation after its lease expires', async t => {
  const db = sqliteD1(t)
  const store = d1Store(db)
  const id = crypto.randomUUID()
  await store.startRun({ id, projectId: 'project-1', visitor: 'visitor-1', prompt: '复杂应用', mode: 'quality' })
  await store.startAttempt({ id: crypto.randomUUID(), runId: id, stage: 'repair', attemptNo: 2, provider: 'fixture', model: 'fixture' })
  await db.prepare('UPDATE generation_runs SET started_at = ? WHERE id = ?').bind(Date.now() - 6 * 60 * 1000, id).run()
  const run = await store.diagnosticRun(id)
  assert.equal(run.status, 'failed')
  assert.equal(run.error_code, 'run_interrupted')
  assert.equal(run.attempts[0].status, 'failed')
})

test('D1 concurrency 0 disables the global cap but keeps per-project serialization', async t => {
  const store = d1Store(sqliteD1(t))
  const first = await store.create(crypto.randomUUID(), 'visitor', '第一个项目')
  const second = await store.create(crypto.randomUUID(), 'visitor', '第二个项目')
  const firstLease = await store.acquire(first, 0, 30000)
  const secondLease = await store.acquire(second, 0, 30000)
  await assert.rejects(store.acquire(first, 0, 30000), { code: 'project_busy' })
  await firstLease.release()
  await secondLease.release()
})

test('D1 isolates dialogue, code, versions and history across projects for one visitor', async t => {
  const store = d1Store(sqliteD1(t))
  let app = await store.create(crypto.randomUUID(), 'same-visitor', 'App project', 'app')
  let content = await store.create(crypto.randomUUID(), 'same-visitor', 'Content project', 'content')

  app = await store.save(app, 'APP_PROMPT_PRIVATE', { html: '<main>APP_CODE_PRIVATE</main>', model: 'app-model', provider: 'fixture' })
  content = await store.save(content, 'CONTENT_PROMPT_PRIVATE', { markdown: '# CONTENT_CODE_PRIVATE', model: 'writer-model', provider: 'fixture' })
  app = await store.save(app, 'APP_EDIT_PRIVATE', { html: '<main>APP_CODE_V2_PRIVATE</main>', model: 'app-model', provider: 'fixture' })

  const appDetail = await store.detail(app)
  const contentDetail = await store.detail(content)
  const appHistory = await store.history(app.id, app.head)
  const contentHistory = await store.history(content.id, content.head)
  assert.equal(appDetail.active.html, '<main>APP_CODE_V2_PRIVATE</main>')
  assert.equal(appDetail.versions.length, 2)
  assert.equal(contentDetail.active.markdown, '# CONTENT_CODE_PRIVATE')
  assert.equal(contentDetail.versions.length, 1)
  assert.match(JSON.stringify(appDetail.messages), /APP_PROMPT_PRIVATE|APP_EDIT_PRIVATE/)
  assert.doesNotMatch(JSON.stringify(appDetail), /CONTENT_PROMPT_PRIVATE|CONTENT_CODE_PRIVATE/)
  assert.match(JSON.stringify(contentDetail), /CONTENT_PROMPT_PRIVATE|CONTENT_CODE_PRIVATE/)
  assert.doesNotMatch(JSON.stringify(contentDetail), /APP_PROMPT_PRIVATE|APP_CODE_PRIVATE/)
  assert.match(JSON.stringify(appHistory), /APP_PROMPT_PRIVATE|APP_EDIT_PRIVATE/)
  assert.doesNotMatch(JSON.stringify(appHistory), /CONTENT_PROMPT_PRIVATE|CONTENT_CODE_PRIVATE/)
  assert.match(JSON.stringify(contentHistory), /CONTENT_PROMPT_PRIVATE/)
  assert.doesNotMatch(JSON.stringify(contentHistory), /APP_PROMPT_PRIVATE|APP_CODE_PRIVATE/)
})

test('D1 has no hidden per-visitor project cap or per-project version cap', async t => {
  const store = d1Store(sqliteD1(t))
  const projects = []
  for (let index = 0; index < 21; index++) {
    projects.push(await store.create(crypto.randomUUID(), 'unlimited-visitor', `项目 ${index + 1}`))
  }
  assert.equal((await store.list('unlimited-visitor')).length, 21)

  let current = projects[0]
  for (let index = 1; index <= 61; index++) {
    const lease = await store.acquire(current, 0, 30000)
    current = await store.save(current, `版本 ${index}`, {
      html: `<main>版本 ${index}</main>`, model: 'fixture-model', provider: 'fixture',
    }, lease.token)
    await lease.release()
  }
  assert.equal((await store.detail(current)).versions.length, 61)
})

test('large image payloads survive save, read and rollback with atomic chunk storage', async t => {
  const store = d1Store(sqliteD1(t))
  const project = await store.create(crypto.randomUUID(), 'image-owner', '未命名应用')
  const large = '<img src="data:image/png;base64,' + 'A'.repeat(2500000) + '">'
  const lease = await store.acquire(project, 1, 30000)
  const first = await store.save(project, '生成宣传图', {html:large,model:'image-model',provider:'model91'}, lease.token)
  await lease.release()
  assert.equal((await store.version(project.id, first.head)).html,large)
  assert.equal((await store.detail(first)).active.html,large)
  const nextLease = await store.acquire(first, 1, 30000)
  const second = await store.save(first, '新图片', {html:'next-image',model:'image-model',provider:'model91'},nextLease.token)
  await nextLease.release()
  const rollback = await store.rollback(second,await store.version(project.id,first.head),second.head)
  assert.equal((await store.detail(rollback)).active.html,large)
})

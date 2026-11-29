import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AppError } from './models.js'

export function database(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL,
      head INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS projects_owner ON projects(owner, updated_at DESC);
    CREATE TABLE IF NOT EXISTS versions (
      id INTEGER PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
      number INTEGER NOT NULL, parent_id INTEGER REFERENCES versions(id), restored_from INTEGER REFERENCES versions(id),
      html TEXT NOT NULL, model TEXT NOT NULL, provider TEXT NOT NULL, summary TEXT NOT NULL, created_at TEXT NOT NULL,
      UNIQUE(project_id, number)
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
      version_id INTEGER REFERENCES versions(id), role TEXT NOT NULL, content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_project ON messages(project_id, id);
    CREATE TABLE IF NOT EXISTS visitor_requests (
      visitor TEXT NOT NULL, ip TEXT NOT NULL, ts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS visitor_requests_ts ON visitor_requests(ts);
    CREATE TABLE IF NOT EXISTS usage (day TEXT PRIMARY KEY, attempts INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS model_cooldowns (route TEXT PRIMARY KEY, retry_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS generation_runs (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, visitor TEXT NOT NULL, prompt TEXT NOT NULL, mode TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running', kind TEXT, task TEXT, reason TEXT,
      classifier_model TEXT, classifier_provider TEXT, model TEXT, provider TEXT,
      error_code TEXT, error_message TEXT, version_id INTEGER, duration_ms INTEGER,
      started_at INTEGER NOT NULL, finished_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS generation_runs_recent ON generation_runs(started_at DESC);
    CREATE INDEX IF NOT EXISTS generation_runs_project ON generation_runs(project_id, started_at DESC);
    CREATE TABLE IF NOT EXISTS generation_attempts (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES generation_runs(id) ON DELETE CASCADE,
      stage TEXT NOT NULL, attempt_no INTEGER NOT NULL, provider TEXT, model TEXT,
      status TEXT NOT NULL DEFAULT 'running', upstream_status INTEGER, upstream_code TEXT, request_excerpt TEXT,
      response_id TEXT, finish_reason TEXT, input_tokens INTEGER, output_tokens INTEGER,
      duration_ms INTEGER, error_code TEXT, error_message TEXT, response_excerpt TEXT,
      started_at INTEGER NOT NULL, finished_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS generation_attempts_run ON generation_attempts(run_id, started_at);
  `)

  if (!db.prepare('PRAGMA table_info(projects)').all().some(column => column.name === 'kind')) {
    db.exec("ALTER TABLE projects ADD COLUMN kind TEXT NOT NULL DEFAULT 'app' CHECK(kind IN ('app', 'content'))")
  }
  if (!db.prepare('PRAGMA table_info(versions)').all().some(column => column.name === 'markdown')) {
    db.exec('ALTER TABLE versions ADD COLUMN markdown TEXT')
  }

  function transaction(operation) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  const query = (sql, ...args) => db.prepare(sql).all(...args)
  const get = (sql, ...args) => db.prepare(sql).get(...args)
  const run = (sql, ...args) => db.prepare(sql).run(...args)
  const owned = (id, owner) => get('SELECT * FROM projects WHERE id = ? AND owner = ?', id, owner)
  const version = (project, id) => get('SELECT * FROM versions WHERE project_id = ? AND id = ?', project, id)
  const diagnosticRunFields = {
    status: 'status', kind: 'kind', task: 'task', reason: 'reason', classifierModel: 'classifier_model',
    classifierProvider: 'classifier_provider', model: 'model', provider: 'provider', errorCode: 'error_code',
    errorMessage: 'error_message', versionId: 'version_id', durationMs: 'duration_ms', finishedAt: 'finished_at',
  }
  function reconcileStaleRuns() {
    const now = Date.now()
    const cutoff = now - 15 * 60 * 1000
    const expiredGeneration = `started_at < ? AND EXISTS (
      SELECT 1 FROM generation_attempts a WHERE a.run_id = generation_runs.id
        AND a.stage IN ('generation', 'repair', 'image')) AND (
      SELECT max(a.started_at) FROM generation_attempts a WHERE a.run_id = generation_runs.id) < ?`
    const stale = `status = 'running' AND (started_at < ? OR (${expiredGeneration}))`
    transaction(() => {
      run(`UPDATE generation_attempts SET status = 'failed', error_code = 'run_interrupted',
        error_message = '请求中断，未收到最终结果。', duration_ms = ? - started_at, finished_at = ?
        WHERE status = 'running' AND run_id IN
          (SELECT id FROM generation_runs WHERE ${stale})`, now, now, cutoff, now - 5 * 60 * 1000, now - 3 * 60 * 1000)
      run(`UPDATE generation_runs SET status = 'failed', error_code = 'run_interrupted',
        error_message = '请求中断或服务提前结束，未确认生成结果。请检查项目当前版本。',
        duration_ms = ? - started_at, finished_at = ?
        WHERE ${stale}`, now, now, cutoff, now - 5 * 60 * 1000, now - 3 * 60 * 1000)
    })
  }

  function appendVersion(project, data) {
    const latest = get('SELECT max(number) AS number FROM versions WHERE project_id = ?', project.id)
    const date = new Date().toISOString()
    const { lastInsertRowid } = run(`
      INSERT INTO versions (project_id, number, parent_id, restored_from, html, markdown, model, provider, summary, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, project.id, (latest.number ?? 0) + 1, project.head, data.restoredFrom ?? null,
    data.html ?? '', data.markdown ?? null, data.model, data.provider, data.summary, date)
    run('UPDATE projects SET head = ?, updated_at = ? WHERE id = ?', lastInsertRowid, date, project.id)
    return lastInsertRowid
  }

  function message(project, versionId, role, content) {
    run('INSERT INTO messages (project_id, version_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)',
      project, versionId, role, content, new Date().toISOString())
  }

  return {
    close: () => db.close(),
    startRun(record) {
      const now = Date.now()
      run('DELETE FROM generation_runs WHERE started_at < ?', now - 30 * 86400000)
      run(`INSERT INTO generation_runs (id, project_id, visitor, prompt, mode, status, started_at)
        VALUES (?, ?, ?, ?, ?, 'running', ?)`, record.id, record.projectId, record.visitor, record.prompt, record.mode, now)
    },
    updateRun(id, fields) {
      const values = Object.entries(fields).filter(([name]) => diagnosticRunFields[name])
      if (!values.length) return
      run(`UPDATE generation_runs SET ${values.map(([name]) => `${diagnosticRunFields[name]} = ?`).join(', ')} WHERE id = ?`,
        ...values.map(([, value]) => value ?? null), id)
    },
    startAttempt(record) {
      run(`INSERT INTO generation_attempts (id, run_id, stage, attempt_no, provider, model, status, request_excerpt, started_at)
        VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?)`, record.id, record.runId, record.stage, record.attemptNo,
      record.provider ?? null, record.model ?? null, record.requestExcerpt ?? null, Date.now())
    },
    finishAttempt(id, result) {
      run(`UPDATE generation_attempts SET status = ?, upstream_status = ?, upstream_code = ?, response_id = ?,
        finish_reason = ?, input_tokens = ?, output_tokens = ?, duration_ms = ?, error_code = ?,
        error_message = ?, response_excerpt = ?, finished_at = ? WHERE id = ?`,
      result.status, result.upstreamStatus ?? null, result.upstreamCode ?? null, result.responseId ?? null,
      result.finishReason ?? null, result.inputTokens ?? null, result.outputTokens ?? null, result.durationMs ?? null,
      result.errorCode ?? null, result.errorMessage ?? null, result.responseExcerpt ?? null, Date.now(), id)
    },
    diagnosticRun(id) {
      reconcileStaleRuns()
      const runRecord = get('SELECT * FROM generation_runs WHERE id = ?', id)
      return runRecord ? { ...runRecord, attempts: query('SELECT * FROM generation_attempts WHERE run_id = ? ORDER BY started_at, attempt_no', id) } : null
    },
    recentDiagnosticRuns(limit = 10) {
      return query('SELECT * FROM generation_runs ORDER BY started_at DESC LIMIT ?', Math.max(1, Math.min(100, limit)))
    },
    diagnosticRuns({ queryText = '', status = '', model = '', limit = 30, offset = 0 } = {}) {
      reconcileStaleRuns()
      const term = `%${String(queryText).slice(0, 120)}%`
      const statusFilter = status && status !== 'all'
      const modelFilter = Boolean(model && model !== 'all')
      const where = `WHERE (? = '' OR status = ?) AND (? = '' OR model = ? OR classifier_model = ?)
        AND (? = '' OR prompt LIKE ? OR project_id LIKE ? OR id LIKE ?)`
      const args = [statusFilter ? status : '', status, modelFilter ? model : '', model, model,
        queryText ? 'search' : '', term, term, term]
      const total = get(`SELECT count(*) AS total FROM generation_runs ${where}`, ...args).total
      const runs = query(`SELECT id, project_id, prompt, mode, status, kind, task, classifier_model,
        classifier_provider, model, provider, error_code, error_message, version_id, duration_ms,
        started_at, finished_at FROM generation_runs ${where}
        ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?`, ...args,
      Math.max(1, Math.min(50, limit)), Math.max(0, Math.min(100000, offset)))
      return { runs, total }
    },
    list: owner => query(`SELECT id, name, head, kind, updated_at,
      EXISTS (SELECT 1 FROM messages WHERE messages.project_id = projects.id) AS has_messages
      FROM projects WHERE owner = ? ORDER BY updated_at DESC`, owner),
    owned,
    version,
    detail(project) {
      return {
        project,
        active: project.head ? version(project.id, project.head) : null,
        versions: query('SELECT id, number, parent_id, restored_from, model, provider, summary, created_at FROM versions WHERE project_id = ? ORDER BY number DESC', project.id),
        messages: query('SELECT id, version_id, role, content, created_at FROM messages WHERE project_id = ? ORDER BY id', project.id),
      }
    },
    create(id, owner, name, kind = 'app') {
      return transaction(() => {
        const now = new Date().toISOString()
        run('INSERT INTO projects (id, owner, name, kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', id, owner, name, kind, now, now)
        return owned(id, owner)
      })
    },
    setKind(project, kind) {
      if (project.head) throw new AppError(409, 'project_kind_locked', '已有版本的项目类型不能更改。')
      const result = run('UPDATE projects SET kind = ? WHERE id = ? AND owner = ? AND head IS NULL', kind, project.id, project.owner)
      if (!result.changes) throw new AppError(409, 'version_conflict', '项目状态已变化，请刷新后重试。')
      return owned(project.id, project.owner)
    },
    history(project, head) {
      const draftMessages = query("SELECT role, content FROM messages WHERE project_id = ? AND version_id IS NULL AND role IN ('user', 'assistant') ORDER BY id DESC LIMIT 8", project).reverse()
      if (!head) return draftMessages
      const history = [...draftMessages]
      let current = head
      let depth = 0
      while (current && depth < 3) {
        const record = version(project, current)
        if (record.restored_from) {
          current = record.restored_from
          continue
        }
        history.unshift(...query("SELECT role, content FROM messages WHERE version_id = ? AND role IN ('user', 'assistant') ORDER BY id", current))
        current = record.parent_id
        depth++
      }
      return history
    },
    save(project, prompt, result) {
      return transaction(() => {
        if (owned(project.id, project.owner).head !== project.head) {
          throw new AppError(409, 'version_conflict', '当前版本已变化，请刷新后重新提交修改。')
        }
        const summary = project.kind === 'content'
          ? (project.head ? '已更新内容。' : '已完成内容初稿。')
          : (project.head ? '已根据要求更新应用。' : '已生成首个可预览版本。')
        const id = appendVersion(project, { ...result, summary: prompt.slice(0, 120) })
        if (!project.head && ['未命名应用', '未命名内容'].includes(project.name)) {
          run('UPDATE projects SET name = ? WHERE id = ?', prompt.replace(/\s+/g, ' ').slice(0, 26), project.id)
        }
        message(project.id, id, 'user', prompt)
        message(project.id, id, 'assistant', summary)
        return owned(project.id, project.owner)
      })
    },
    saveConversation(project, prompt, reply) {
      return transaction(() => {
        const latest = owned(project.id, project.owner)
        if (!latest || latest.head !== project.head) throw new AppError(409, 'version_conflict', '当前项目状态已变化，请刷新后重试。')
        const date = new Date().toISOString()
        message(project.id, project.head, 'user', prompt)
        message(project.id, project.head, 'assistant', reply)
        run('UPDATE projects SET updated_at = ? WHERE id = ? AND owner = ? AND head IS ?', date, project.id, project.owner, project.head)
        return owned(project.id, project.owner)
      })
    },
    rollback(project, target, expected) {
      return transaction(() => {
        const latest = owned(project.id, project.owner)
        if (latest.head !== expected) throw new AppError(409, 'version_conflict', '当前版本已变化，请刷新后重试。')
        if (latest.head === target.id) return latest
        const summary = `恢复版本 v${target.number}`
        const id = appendVersion(latest, { ...target, restoredFrom: target.id, summary })
        message(project.id, id, 'system', `已${summary}。`)
        return owned(project.id, project.owner)
      })
    },
    reserveVisitor(visitor, ip, limit) {
      transaction(() => {
        const now = Date.now()
        run('DELETE FROM visitor_requests WHERE ts < ?', now - 600000)
        if (get('SELECT count(*) AS count FROM visitor_requests WHERE visitor = ? OR ip = ?', visitor, ip).count >= limit) {
          throw new AppError(429, 'visitor_limit', '调用过于频繁，请稍后再试。每 10 分钟的额度有限。')
        }
        run('INSERT INTO visitor_requests VALUES (?, ?, ?)', visitor, ip, now)
      })
    },
    modelCooldowns(now) {
      return query('SELECT route FROM model_cooldowns WHERE retry_at > ?', now)
    },
    coolModel(route, retryAt) {
      run(`INSERT INTO model_cooldowns VALUES (?, ?)
        ON CONFLICT(route) DO UPDATE SET retry_at = max(model_cooldowns.retry_at, excluded.retry_at)`, route, retryAt)
    },
    charge(daily, total) {
      transaction(() => {
        const day = new Date().toISOString().slice(0, 10)
        const today = get('SELECT attempts FROM usage WHERE day = ?', day)?.attempts ?? 0
        const consumed = get('SELECT coalesce(sum(attempts), 0) AS total FROM usage').total
        if (today >= daily || consumed >= total) {
          throw new AppError(429, 'budget_exhausted', '演示模型调用额度已用完，请稍后联系维护者。')
        }
        run('INSERT INTO usage VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET attempts = attempts + 1', day)
      })
    },
  }
}

import { AppError } from '../server/models.js'

const versionMetadata = 'id, number, parent_id, restored_from, model, provider, summary, created_at'
const conflict = () => new AppError(409, 'version_conflict', '当前版本已变化，请刷新后重试。')
const busy = () => new AppError(409, 'project_busy', '此项目正在生成，请等待当前请求完成。')

export function d1Store(db) {
  function sql(statement, ...args) {
    const prepared = db.prepare(statement)
    return args.length ? prepared.bind(...args) : prepared
  }

  const owned = (id, owner) => sql('SELECT * FROM projects WHERE id = ? AND owner = ?', id, owner).first()
  const version = async (project, id) => hydrate(await sql(`SELECT ${versionMetadata}, html, markdown FROM versions WHERE project_id = ? AND id = ?`, project, id).first())
  const hasLease = (id, now) => sql('SELECT 1 FROM generation_leases WHERE project_id = ? AND expires > ?', id, now).first()
  async function reconcileStaleRuns() {
    const now = Date.now()
    const cutoff = now - 15 * 60 * 1000
    const expiredGeneration = `started_at < ? AND EXISTS (
      SELECT 1 FROM generation_attempts a WHERE a.run_id = generation_runs.id
        AND a.stage IN ('generation', 'repair', 'image')) AND NOT EXISTS (
      SELECT 1 FROM generation_leases l WHERE l.project_id = generation_runs.project_id AND l.expires > ?)`
    const stale = `status = 'running' AND (started_at < ? OR (${expiredGeneration}))`
    await db.batch([
      sql(`UPDATE generation_attempts SET status = 'failed', error_code = 'run_interrupted',
        error_message = '请求中断，未收到最终结果。', duration_ms = ? - started_at, finished_at = ?
        WHERE status = 'running' AND run_id IN
          (SELECT id FROM generation_runs WHERE ${stale})`, now, now, cutoff, now - 5 * 60 * 1000, now),
      sql(`UPDATE generation_runs SET status = 'failed', error_code = 'run_interrupted',
        error_message = '请求中断或 Worker 提前结束，未确认生成结果。请检查项目当前版本。',
        duration_ms = ? - started_at, finished_at = ?
        WHERE ${stale}`, now, now, cutoff, now - 5 * 60 * 1000, now),
    ])
  }

  async function hydrate(row) {
    if (!row || row.html !== 'forma:chunked-html') return row
    const { results } = await sql('SELECT content FROM version_payloads WHERE version_id = ? ORDER BY part', row.id).all()
    if (!results.length) throw new AppError(500, 'image_missing', '图片数据暂时无法读取，请重试。')
    return { ...row, html: results.map(part => part.content).join('') }
  }

  async function append(project, result, dialogue, token, rename) {
    const mutation = crypto.randomUUID()
    const now = Date.now()
    const date = new Date(now).toISOString()
    const leaseGuard = token
      ? 'EXISTS (SELECT 1 FROM generation_leases WHERE project_id = projects.id AND expires > ? AND token = ?)'
      : 'NOT EXISTS (SELECT 1 FROM generation_leases WHERE project_id = projects.id AND expires > ?)'
    const html = result.html ?? ''
    const chunks = html.length > 500000 ? html.match(/[\s\S]{1,500000}/g) : []
    const changes = await db.batch([
      sql(`INSERT INTO versions (project_id, number, parent_id, restored_from, html, markdown, model, provider, summary, created_at, mutation)
        SELECT id, coalesce((SELECT max(number) FROM versions WHERE project_id = projects.id), 0) + 1,
          head, ?, ?, ?, ?, ?, ?, ?, ?
        FROM projects WHERE id = ? AND owner = ? AND head IS ? AND ${leaseGuard}`,
        result.restoredFrom ?? null, chunks.length ? 'forma:chunked-html' : html, result.markdown ?? null, result.model, result.provider, result.summary,
        date, mutation, project.id, project.owner, project.head, now, ...(token ? [token] : [])),
      ...chunks.map((content, part) => sql(`
        INSERT INTO version_payloads (version_id, part, content)
        SELECT id, ?, ? FROM versions WHERE mutation = ?
      `, part, content, mutation)),
      sql(`UPDATE projects SET head = (SELECT id FROM versions WHERE mutation = ?),
        updated_at = ?, name = coalesce(?, name)
        WHERE id = ? AND EXISTS (SELECT 1 FROM versions WHERE mutation = ?)`, mutation, date, rename, project.id, mutation),
      ...dialogue.map(({ role, content }) => sql(`
        INSERT INTO messages (project_id, version_id, role, content, created_at)
        SELECT project_id, id, ?, ?, ? FROM versions WHERE mutation = ?
      `, role, content, date, mutation)),
      sql('SELECT * FROM projects WHERE id = ? AND owner = ?', project.id, project.owner),
    ])
    if (!changes[0].meta.changes) {
      if (changes.at(-1).results[0]?.head !== project.head) throw conflict()
      if (!token && await hasLease(project.id, now)) throw busy()
      if (token) {
        const lease = await sql('SELECT 1 FROM generation_leases WHERE project_id = ? AND token = ? AND expires > ?',
          project.id, token, now).first()
        if (!lease) throw new AppError(409, 'generation_expired', '生成请求已过期，请重试。')
      }
      throw new AppError(409, 'version_conflict', '当前版本状态已变化，请刷新后重试。')
    }
    return changes.at(-1).results[0]
  }

  return {
    owned,
    version,
    async startRun(record) {
      const now = Date.now()
      await db.batch([
        sql('DELETE FROM generation_runs WHERE started_at < ?', now - 30 * 86400000),
        sql(`INSERT INTO generation_runs (id, project_id, visitor, prompt, mode, status, started_at)
          VALUES (?, ?, ?, ?, ?, 'running', ?)`, record.id, record.projectId, record.visitor, record.prompt, record.mode, now),
      ])
    },
    async updateRun(id, fields) {
      const columns = {
        status: 'status', kind: 'kind', task: 'task', reason: 'reason', classifierModel: 'classifier_model',
        classifierProvider: 'classifier_provider', model: 'model', provider: 'provider', errorCode: 'error_code',
        errorMessage: 'error_message', versionId: 'version_id', durationMs: 'duration_ms', finishedAt: 'finished_at',
      }
      const entries = Object.entries(fields).filter(([key]) => columns[key])
      if (!entries.length) return
      await sql(`UPDATE generation_runs SET ${entries.map(([key]) => `${columns[key]} = ?`).join(', ')} WHERE id = ?`,
        ...entries.map(([, value]) => value ?? null), id).run()
    },
    async startAttempt(record) {
      await sql(`INSERT INTO generation_attempts (id, run_id, stage, attempt_no, provider, model, status, request_excerpt, started_at)
        VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?)`, record.id, record.runId, record.stage, record.attemptNo,
      record.provider ?? null, record.model ?? null, record.requestExcerpt ?? null, Date.now()).run()
    },
    async finishAttempt(id, result) {
      await sql(`UPDATE generation_attempts SET status = ?, upstream_status = ?, upstream_code = ?, response_id = ?,
        finish_reason = ?, input_tokens = ?, output_tokens = ?, duration_ms = ?, error_code = ?,
        error_message = ?, response_excerpt = ?, finished_at = ? WHERE id = ?`,
      result.status, result.upstreamStatus ?? null, result.upstreamCode ?? null, result.responseId ?? null,
      result.finishReason ?? null, result.inputTokens ?? null, result.outputTokens ?? null, result.durationMs ?? null,
      result.errorCode ?? null, result.errorMessage ?? null, result.responseExcerpt ?? null, Date.now(), id).run()
    },
    async diagnosticRun(id) {
      await reconcileStaleRuns()
      const record = await sql('SELECT * FROM generation_runs WHERE id = ?', id).first()
      if (!record) return null
      return { ...record, attempts: (await sql('SELECT * FROM generation_attempts WHERE run_id = ? ORDER BY started_at, attempt_no', id).all()).results }
    },
    async recentDiagnosticRuns(limit = 10) {
      return (await sql('SELECT * FROM generation_runs ORDER BY started_at DESC LIMIT ?', Math.max(1, Math.min(100, limit))).all()).results
    },
    async diagnosticRuns({ queryText = '', status = '', model = '', limit = 30, offset = 0 } = {}) {
      await reconcileStaleRuns()
      const term = `%${String(queryText).slice(0, 120)}%`
      const statusFilter = status && status !== 'all'
      const modelFilter = Boolean(model && model !== 'all')
      const where = `WHERE (? = '' OR status = ?) AND (? = '' OR model = ? OR classifier_model = ?)
        AND (? = '' OR prompt LIKE ? OR project_id LIKE ? OR id LIKE ?)`
      const args = [statusFilter ? status : '', status, modelFilter ? model : '', model, model,
        queryText ? 'search' : '', term, term, term]
      const count = await sql(`SELECT count(*) AS total FROM generation_runs ${where}`, ...args).first()
      const { results } = await sql(`SELECT id, project_id, prompt, mode, status, kind, task, classifier_model,
        classifier_provider, model, provider, error_code, error_message, version_id, duration_ms,
        started_at, finished_at FROM generation_runs ${where}
        ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?`, ...args,
      Math.max(1, Math.min(50, limit)), Math.max(0, Math.min(100000, offset))).all()
      return { runs: results, total: count?.total ?? 0 }
    },
    async list(owner) {
      return (await sql(`SELECT id, name, head, kind, updated_at,
        EXISTS (SELECT 1 FROM messages WHERE messages.project_id = projects.id) AS has_messages
        FROM projects WHERE owner = ? ORDER BY updated_at DESC`, owner).all()).results
    },
    async detail(project) {
      const [active, versions, messages] = await db.batch([
        sql(`SELECT ${versionMetadata}, html, markdown FROM versions WHERE project_id = ? AND id IS ?`, project.id, project.head),
        sql(`SELECT ${versionMetadata} FROM versions WHERE project_id = ? AND number <= coalesce(
          (SELECT number FROM versions WHERE id = ?), 0) ORDER BY number DESC`, project.id, project.head),
        sql(`SELECT id, version_id, role, content, created_at FROM messages WHERE project_id = ?
          AND (version_id IS NULL OR version_id <= coalesce(?, 0)) ORDER BY id`, project.id, project.head),
      ])
      return { project, active: await hydrate(active.results[0] ?? null), versions: versions.results, messages: messages.results }
    },
    async create(id, owner, name, kind = 'app') {
      const now = new Date().toISOString()
      return sql(`INSERT INTO projects (id, owner, name, kind, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?) RETURNING *`, id, owner, name, kind, now, now).first()
    },
    async setKind(project, kind) {
      if (project.head) throw new AppError(409, 'project_kind_locked', '已有版本的项目类型不能更改。')
      const result = await sql('UPDATE projects SET kind = ? WHERE id = ? AND owner = ? AND head IS NULL', kind, project.id, project.owner).run()
      if (!result.meta.changes) throw new AppError(409, 'version_conflict', '项目状态已变化，请刷新后重试。')
      return owned(project.id, project.owner)
    },
    async history(project, head) {
      const draftMessages = (await sql(`SELECT id, role, content FROM messages WHERE project_id = ? AND version_id IS NULL
        AND role IN ('user', 'assistant') ORDER BY id DESC LIMIT 8`, project).all()).results.reverse()
      if (!head) return draftMessages
      const versionMessages = (await sql(`
        WITH RECURSIVE chain(id, depth) AS (
          SELECT ?, 0 UNION ALL
          SELECT coalesce(v.restored_from, v.parent_id), chain.depth + (v.restored_from IS NULL)
          FROM chain JOIN versions v ON v.id = chain.id
          WHERE v.project_id = ? AND chain.depth < 3 AND coalesce(v.restored_from, v.parent_id) IS NOT NULL
        )
        SELECT m.id, m.role, substr(m.content, 1, 1000) AS content
        FROM chain JOIN messages m ON chain.id = m.version_id
        WHERE chain.depth < 3 AND m.role IN ('user', 'assistant')
        ORDER BY m.id
      `, head, project).all()).results
      return [...versionMessages, ...draftMessages].sort((a, b) => a.id - b.id)
    },
    save(project, prompt, result, token) {
      const rename = !project.head && ['未命名应用', '未命名内容'].includes(project.name) ? prompt.replace(/\s+/g, ' ').slice(0, 26) : null
      return append(project, { ...result, summary: prompt.slice(0, 120) }, [
        { role: 'user', content: prompt },
        { role: 'assistant', content: project.kind === 'content'
          ? (project.head ? '已更新内容。' : '已完成内容初稿。')
          : (project.head ? '已根据要求更新应用。' : '已生成首个可预览版本。') },
      ], token, rename)
    },
    async saveConversation(project, prompt, reply, token) {
      const now = new Date().toISOString()
      const leaseGuard = token
        ? 'EXISTS (SELECT 1 FROM generation_leases WHERE project_id = projects.id AND expires > ? AND token = ?)'
        : 'NOT EXISTS (SELECT 1 FROM generation_leases WHERE project_id = projects.id AND expires > ?)'
      const args = token ? [Date.now(), token] : [Date.now()]
      const changes = await db.batch([
        sql(`INSERT INTO messages (project_id, version_id, role, content, created_at)
          SELECT id, head, 'user', ?, ? FROM projects
          WHERE id = ? AND owner = ? AND head IS ? AND ${leaseGuard}`,
        prompt, now, project.id, project.owner, project.head, ...args),
        sql(`INSERT INTO messages (project_id, version_id, role, content, created_at)
          SELECT id, head, 'assistant', ?, ? FROM projects
          WHERE id = ? AND owner = ? AND head IS ? AND ${leaseGuard}`,
        reply, now, project.id, project.owner, project.head, ...args),
        sql(`UPDATE projects SET updated_at = ? WHERE id = ? AND owner = ? AND head IS ? AND ${leaseGuard}`,
        now, project.id, project.owner, project.head, ...args),
        sql('SELECT * FROM projects WHERE id = ? AND owner = ?', project.id, project.owner),
      ])
      if (!changes[0].meta.changes || !changes[1].meta.changes || !changes[2].meta.changes) {
        const latest = changes.at(-1).results[0]
        if (latest?.head !== project.head) throw conflict()
        if (token) {
          const lease = await sql('SELECT 1 FROM generation_leases WHERE project_id = ? AND token = ? AND expires > ?',
            project.id, token, Date.now()).first()
          if (!lease) throw new AppError(409, 'generation_expired', '对话请求已过期，请重试。')
        } else if (await hasLease(project.id, Date.now())) throw busy()
        throw conflict()
      }
      return changes.at(-1).results[0]
    },
    async rollback(project, target, expected) {
      if (project.head !== expected) throw conflict()
      if (project.head === target.id) return project
      const summary = `恢复版本 v${target.number}`
      return append(project, { ...target, restoredFrom: target.id, summary }, [
        { role: 'system', content: `已${summary}。` },
      ], null, null)
    },
    async acquire(project, limit, duration) {
      const now = Date.now()
      const token = crypto.randomUUID()
      const claimed = await sql(`
        INSERT INTO generation_leases (project_id, token, expires)
        SELECT id, ?, ? FROM projects WHERE id = ? AND owner = ? AND head IS ?
          AND (? = 0 OR (SELECT count(*) FROM generation_leases WHERE expires > ?) < ?)
        ON CONFLICT(project_id) DO UPDATE SET token = excluded.token, expires = excluded.expires
        WHERE generation_leases.expires <= ?
        RETURNING token
      `, token, now + duration, project.id, project.owner, project.head, limit, now, limit, now).first()
      if (!claimed) {
        const latest = await owned(project.id, project.owner)
        if (latest?.head !== project.head) throw conflict()
        if (await hasLease(project.id, now)) throw busy()
        throw new AppError(503, 'service_busy', '工作台正在处理其他请求，请稍后重试。')
      }
      return { token, release: () => sql('DELETE FROM generation_leases WHERE project_id = ? AND token = ?', project.id, token).run() }
    },
    async reserveVisitor(visitor, ip, limit) {
      const now = Date.now()
      const [, result] = await db.batch([
        sql('DELETE FROM visitor_requests WHERE ts < ?', now - 600000),
        sql(`INSERT INTO visitor_requests (visitor, ip, ts) SELECT ?, ?, ?
          WHERE (SELECT count(*) FROM visitor_requests WHERE visitor = ? OR ip = ?) < ?`,
        visitor, ip, now, visitor, ip, limit),
      ])
      if (!result.meta.changes) throw new AppError(429, 'visitor_limit', '调用过于频繁，请稍后再试。每 10 分钟的额度有限。')
    },
    async modelCooldowns(now) {
      return (await sql('SELECT route FROM model_cooldowns WHERE retry_at > ?', now).all()).results
    },
    async coolModel(route, retryAt) {
      await sql(`INSERT INTO model_cooldowns VALUES (?, ?)
        ON CONFLICT(route) DO UPDATE SET retry_at = max(model_cooldowns.retry_at, excluded.retry_at)`, route, retryAt).run()
    },
    async charge(daily, total) {
      const day = new Date().toISOString().slice(0, 10)
      const result = await sql(`INSERT INTO usage (day, attempts)
        SELECT ?, 1 WHERE coalesce((SELECT attempts FROM usage WHERE day = ?), 0) < ?
        AND (SELECT coalesce(sum(attempts), 0) FROM usage) < ?
        ON CONFLICT(day) DO UPDATE SET attempts = usage.attempts + 1
      `, day, day, daily, total).run()
      if (!result.meta.changes) throw new AppError(429, 'budget_exhausted', '演示模型调用额度已用完，请稍后联系维护者。')
    },
  }
}

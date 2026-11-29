import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import express from 'express'
import { IMAGE_UNAVAILABLE } from '../shared/intent.js'
import { AppError, availableModels, candidatesFor, classifyRequest, coolCandidate, generateImage, integer, modelConfig, MODES, routedCompletion, selectCandidate, TASKS } from './models.js'
import { contentMessages, generationMessages, previewMarkup, repairMessages, validateContent, validateHtml } from './code.js'

const COOKIE = 'forma_session'
const ADMIN_COOKIE = 'forma_admin'
const ADMIN_SESSION_MS = 8 * 60 * 60 * 1000
const MAX_PROMPT = 2000
const MODEL_LABELS = {
  '@cf/google/gemma-4-26b-a4b-it': 'Gemma 4',
  '@cf/zai-org/glm-4.7-flash': 'GLM-4.7-Flash',
  'gemini-3.1-flash-lite': 'Gemini 3.1 Flash-Lite',
  'deepseek-v4.1-flash': 'DeepSeek V4.1 Flash',
  'claude-sonnet-5-5': 'Claude Sonnet 5.5',
  'claude-opus-5-5': 'Claude Opus 5.5',
  'claude-fable-5': 'Claude Fable 5',
}
const PROVIDER_LABELS = { 'workers-ai': 'Cloudflare Workers AI', model91: '模型服务' }
const KIND_LABELS = { app: '网页应用', content: '文字内容', image: '图片文件' }
const projectId = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i
const stateSize = 64 * 1024
const digest = value => createHash('sha256').update(value).digest('hex')
const integerId = value => Number.isSafeInteger(value) && value > 0
const redactDiagnosticText = (value, limit = 4000) => String(value ?? '')
  .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[redacted-key]')
  .replace(/\bBearer\s+[^\s"']+/gi, 'Bearer [redacted]')
  .slice(0, limit)

export function createApi(env, store, { modelChannels, clientIp, classifyIntent } = {}) {
  const app = express()
  const config = modelConfig(env, modelChannels)
  const concurrency = integer(env, 'MODEL_CONCURRENCY', 0, 0, 10)
  const visitorLimit = integer(env, 'VISITOR_REQUESTS_PER_10_MINUTES', 0, 0, 100)
  const dailyBudget = integer(env, 'MODEL_DAILY_BUDGET', 0, 0, 10000) || Number.MAX_SAFE_INTEGER
  const totalBudget = integer(env, 'MODEL_TOTAL_BUDGET', 0, 0, 100000) || Number.MAX_SAFE_INTEGER
  const proxyHops = integer(env, 'TRUST_PROXY_HOPS', 0, 0, 5)
  const secureCookie = env.SECURE_COOKIES === '1'
  const adminPassword = typeof env.FORMA_ADMIN_PASSWORD === 'string' && env.FORMA_ADMIN_PASSWORD.length >= 24
    ? env.FORMA_ADMIN_PASSWORD : ''
  const running = new Set()
  function localLease(id, { bypassConcurrency = false } = {}) {
    if (running.has(id)) throw new AppError(409, 'project_busy', '此项目正在生成，请等待当前请求完成。')
    if (!bypassConcurrency && concurrency > 0 && running.size >= concurrency) throw new AppError(503, 'service_busy', '工作台正在处理其他请求，请稍后重试。')
    running.add(id)
    return { release: () => running.delete(id) }
  }

  app.disable('x-powered-by')
  app.set('trust proxy', proxyHops)
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'",
    })
    next()
  })

  const api = express.Router()
  app.use('/api', api)
  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store')
    const fetchSite = req.get('Sec-Fetch-Site')
    if (req.get('X-Forma-Request') !== '1' || req.get('Origin') === 'null'
        || (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none')) {
      return next(new AppError(403, 'request_origin', '此请求必须由工作台页面发起。'))
    }
    next()
  })
  api.use(express.json({ limit: '100kb' }))
  api.use((req, res, next) => {
    let token = req.get('cookie')?.split(';').map(value => value.trim()).find(value => value.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1)
    if (!/^[a-f0-9]{64}$/.test(token || '')) {
      token = randomBytes(32).toString('hex')
      res.cookie(COOKIE, token, {
        httpOnly: true, secure: secureCookie, sameSite: 'strict', maxAge: 180 * 24 * 3600 * 1000, path: '/api',
      })
    }
    req.visitor = digest(token)
    next()
  })

  async function requireProject(req) {
    const project = projectId.test(req.params.id) && await store.owned(req.params.id, req.visitor)
    if (!project) throw new AppError(404, 'project_missing', '项目不存在，或当前浏览器没有访问权限。')
    return project
  }

  async function detail(project) {
    const { owner, ...publicProject } = project
    return { ...await store.detail(project), project: publicProject }
  }

  function adminSession(req) {
    if (!adminPassword) return false
    const cookie = req.get('cookie')?.split(';').map(value => value.trim())
      .find(value => value.startsWith(`${ADMIN_COOKIE}=`))?.slice(ADMIN_COOKIE.length + 1)
    const [expires, nonce, signature, extra] = String(cookie ?? '').split('.')
    if (extra || !/^\d{10,13}$/.test(expires || '') || !/^[a-f0-9]{32}$/.test(nonce || '') || !/^[a-f0-9]{64}$/.test(signature || '')) return false
    const expiry = Number(expires)
    if (!Number.isSafeInteger(expiry) || expiry <= Date.now() || expiry > Date.now() + ADMIN_SESSION_MS + 60000) return false
    const expected = createHmac('sha256', adminPassword).update(`${expires}.${nonce}`).digest()
    const provided = Buffer.from(signature, 'hex')
    return provided.length === expected.length && timingSafeEqual(provided, expected)
  }

  function setAdminSession(res, clear = false) {
    if (clear) {
      res.cookie(ADMIN_COOKIE, '', { httpOnly: true, secure: secureCookie, sameSite: 'strict', maxAge: 0, path: '/api/admin' })
      return
    }
    const expires = String(Date.now() + ADMIN_SESSION_MS)
    const nonce = randomBytes(16).toString('hex')
    const signature = createHmac('sha256', adminPassword).update(`${expires}.${nonce}`).digest('hex')
    res.cookie(ADMIN_COOKIE, `${expires}.${nonce}.${signature}`, {
      httpOnly: true, secure: secureCookie, sameSite: 'strict', maxAge: ADMIN_SESSION_MS, path: '/api/admin',
    })
  }

  function requireAdmin(req) {
    if (!adminPassword) throw new AppError(503, 'admin_unconfigured', '后台尚未配置 FORMA_ADMIN_PASSWORD Worker Secret。')
    if (!adminSession(req)) throw new AppError(401, 'admin_unauthorized', '请先登录管理后台。')
  }

  api.get('/admin/session', (req, res) => {
    res.json({ configured: Boolean(adminPassword), authenticated: adminSession(req) })
  })
  api.post('/admin/login', (req, res) => {
    if (!adminPassword) throw new AppError(503, 'admin_unconfigured', '后台尚未配置 FORMA_ADMIN_PASSWORD Worker Secret。')
    const password = typeof req.body?.password === 'string' ? req.body.password : ''
    const expected = createHash('sha256').update(adminPassword).digest()
    const provided = createHash('sha256').update(password).digest()
    if (!timingSafeEqual(provided, expected)) throw new AppError(401, 'admin_credentials', '密码不正确。')
    setAdminSession(res)
    res.json({ authenticated: true })
  })
  api.post('/admin/logout', (_req, res) => {
    setAdminSession(res, true)
    res.json({ authenticated: false })
  })
  api.get('/admin/runs', async (req, res) => {
    requireAdmin(req)
    const limit = Number(req.query.limit || 30)
    const offset = Number(req.query.offset || 0)
    if (!Number.isInteger(limit) || limit < 1 || limit > 50 || !Number.isInteger(offset) || offset < 0 || offset > 100000
        || (req.query.status && !['all', 'running', 'succeeded', 'failed'].includes(req.query.status))) {
      throw new AppError(400, 'admin_query_invalid', '后台查询参数无效。')
    }
    const result = await store.diagnosticRuns?.({
      queryText: typeof req.query.q === 'string' ? req.query.q.slice(0, 120) : '',
      status: typeof req.query.status === 'string' ? req.query.status : '',
      model: typeof req.query.model === 'string' ? req.query.model.slice(0, 150) : '',
      limit, offset,
    })
    if (!result) throw new AppError(503, 'admin_storage_unavailable', '当前数据库不支持诊断记录查询。')
    res.json(result)
  })
  api.get('/admin/runs/:id', async (req, res) => {
    requireAdmin(req)
    if (!/^[a-f\d-]{36}$/i.test(req.params.id)) throw new AppError(404, 'admin_run_missing', '未找到这条任务记录。')
    const record = await store.diagnosticRun?.(req.params.id)
    if (!record) throw new AppError(404, 'admin_run_missing', '未找到这条任务记录。')
    const { visitor, ...safeRecord } = record
    res.json(safeRecord)
  })

  api.get('/workspace', async (req, res) => res.json({
    projects: await store.list(req.visitor), models: availableModels(config), maxPrompt: MAX_PROMPT,
    maxConcurrentGenerations: concurrency, imageGeneration: Boolean(env.IMAGE_MODEL_ID && config.providers.get('model91')?.key),
  }))
  api.post('/projects', async (req, res) => {
    const { kind = 'app' } = req.body ?? {}
    if (!['app', 'content'].includes(kind)) throw new AppError(400, 'invalid_kind', '请选择内容或应用。')
    const project = await store.create(randomUUID(), req.visitor, kind === 'app' ? '未命名应用' : '未命名内容', kind)
    res.status(201).json(await detail(project))
  })
  api.get('/projects/:id', async (req, res) => res.json(await detail(await requireProject(req))))
  api.get('/projects/:id/runs/:runId', async (req, res) => {
    const project = await requireProject(req)
    if (!projectId.test(req.params.runId)) throw new AppError(404, 'run_missing', '找不到这次任务。')
    const run = await store.diagnosticRun?.(req.params.runId)
    if (!run || run.project_id !== project.id) throw new AppError(404, 'run_missing', '找不到这次任务。')
    const lastAttempt = run.attempts?.at(-1)
    res.json({ status: run.status, errorCode: run.error_code, errorMessage: run.error_message,
      versionId: run.version_id, stage: lastAttempt?.stage ?? null,
      stageStatus: lastAttempt?.status ?? null,
      outputTruncated: Boolean(run.attempts?.some(attempt => attempt.finish_reason === 'length')) })
  })

  api.get('/projects/:id/versions/:versionId', async (req, res) => {
    const project = await requireProject(req)
    const id = Number(req.params.versionId)
    const version = integerId(id) && await store.version(project.id, id)
    if (!version) throw new AppError(404, 'version_missing', '未找到这个版本。')
    res.json({ version })
  })

  api.post('/projects/:id/generate', async (req, res) => {
    let project = await requireProject(req)
    const { prompt, mode, head } = req.body ?? {}
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.trim().length > MAX_PROMPT || typeof mode !== 'string' || !Object.hasOwn(MODES, mode)) {
      throw new AppError(400, 'invalid_prompt', `请输入 1–${MAX_PROMPT} 字的需求并选择生成模式。`)
    }
    if (project.head !== head) throw new AppError(409, 'version_conflict', '当前版本已变化，请刷新后重试。')
    const previous = project.head && await store.version(project.id, project.head)
    const wantsProgress = req.get('Accept') === 'application/x-ndjson'
    const progress = (phase, message) => {
      if (wantsProgress && !res.destroyed) res.write(JSON.stringify({ type: 'progress', phase, message }) + '\n')
    }
    if (wantsProgress) res.set({ 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store, no-transform' })
    let saved
    let failure
    let lease
    let history = []
    let executionModelLabel = ''
    let generationAttemptCount = 0
    const diagnosticRunId = randomUUID()
    if (wantsProgress) res.set('X-Forma-Run-Id', diagnosticRunId)
    const diagnosticStartedAt = Date.now()
    const classifierAttemptIds = new Map()
    let generationAttemptId
    const diagnostic = async (method, ...args) => {
      try { await store[method]?.(...args) }
      catch (error) { console.error('Generation diagnostics write failed.', error.name) }
    }
    try {
      await diagnostic('startRun', {
        id: diagnosticRunId, projectId: project.id, visitor: req.visitor,
        prompt: redactDiagnosticText(prompt.trim()), mode,
      })
      const ip = clientIp?.(req) || req.ip || req.socket.remoteAddress || 'unknown'
      if (visitorLimit > 0) await store.reserveVisitor(req.visitor, digest(ip), visitorLimit)
      history = await store.history(project.id, project.head)
      const context = { kind: project.head ? project.kind : null, hasHead: Boolean(project.head), history }
      const runClassifier = async (entry) => {
        const route = entry ? config.entry : config.classifier
        const modelName = MODEL_LABELS[route?.model] || route?.model || '模型'
        const stage = entry ? 'entry' : 'classifier'
        progress(entry ? 'entry' : 'classify', entry
          ? '正在理解你的需求'
          : `第 1 步 · ${modelName} 正在理解完整需求并初筛`)
        await store.charge(dailyBudget, totalBudget)
        return (classifyIntent || ((text, state, options) => classifyRequest(config, text, state, options)))(prompt.trim(), context, {
          entry, chargeRetry: () => store.charge(dailyBudget, totalBudget),
          onRetry: () => progress(`${stage}_retry`, `${modelName} 未返回有效结果，正在重试`),
          onAttempt: async ({ attemptNo, provider, model, requestExcerpt }) => {
            const id = randomUUID()
            classifierAttemptIds.set(`${stage}:${attemptNo}`, id)
            await diagnostic('startAttempt', { id, runId: diagnosticRunId, stage, attemptNo, provider, model,
              requestExcerpt: redactDiagnosticText(requestExcerpt, 20000) })
          },
          onResponse: async ({ attemptNo, durationMs, ...details }) => {
            const id = classifierAttemptIds.get(`${stage}:${attemptNo}`)
            if (id) await diagnostic('finishAttempt', id, { status: details.empty ? 'empty' : 'received',
              ...details, durationMs, responseExcerpt: redactDiagnosticText(details.responseExcerpt) })
          },
          onFailure: async ({ attemptNo, durationMs, error }) => {
            const id = classifierAttemptIds.get(`${stage}:${attemptNo}`)
            if (id) await diagnostic('finishAttempt', id, { status: 'failed', ...(error.diagnostics ?? {}),
              durationMs, errorCode: error.code, errorMessage: redactDiagnosticText(error.message) })
          },
        })
      }
      let intent
      let usedEntryReply = false
      if (config.entry && !classifyIntent) {
        try {
          intent = await runClassifier(true)
          usedEntryReply = ['conversation', 'clarify'].includes(intent?.kind)
        } catch (error) {
          progress('entry_fallback', `轻量入口模型未返回有效结果，正在用完整需求模型处理：${error.message}`)
        }
      }
      if (!usedEntryReply) intent = await runClassifier(false)
      // URL summaries require source text; this workflow has no browsing tool.
      const asksToReadPages = /(?:summari[sz]e|总结|概述|摘要|归纳).{0,60}(?:pages?|websites?|网页|链接|网址)|(?:pages?|websites?|网页|链接|网址).{0,60}(?:summari[sz]e|总结|概述|摘要|归纳)/i.test(prompt)
        && /https?:\/\/\S+/i.test(prompt)
      if (asksToReadPages) intent = {
        kind: 'conversation', task: 'none', summary: '需要读取网页', reason: '当前没有网页读取能力',
        reply: '我目前不能打开或读取这些网址，因此无法总结页面的实际内容。请粘贴页面正文或提供文件，我可以据此准确总结。',
      }
      const conversational = ['conversation', 'clarify'].includes(intent?.kind)
      if (!intent || !['app', 'content', 'image', 'conversation', 'clarify'].includes(intent.kind)
          || (conversational
            ? intent.task !== 'none' || typeof intent.reply !== 'string' || !intent.reply.trim()
            : !['writing', 'planning', 'build', 'build_complex', 'revision', 'revision_complex'].includes(intent.task))) {
        throw new AppError(502, 'classifier_invalid', '需求分流模型返回的分类无效，请保留需求并重试。')
      }
      await diagnostic('updateRun', diagnosticRunId, {
        kind: intent.kind, task: intent.task, reason: redactDiagnosticText(intent.reason),
        classifierModel: usedEntryReply ? config.entry.model : config.classifier?.model,
        classifierProvider: usedEntryReply ? config.entry.provider : config.classifier?.provider,
      })
      if (conversational) {
        lease = store.acquire
          ? await store.acquire(project, 0, Math.min(config.generationTimeout, 60000) + 30000)
          : localLease(project.id, { bypassConcurrency: true })
        progress('reply', intent.kind === 'clarify' ? '正在确认需求' : '正在回复')
        const updated = await store.saveConversation(project, prompt.trim(), intent.reply.trim(), lease.token)
        saved = { ...await detail(updated), conversation: true }
        progress('reply', intent.kind === 'clarify' ? '已追问一个必要问题，可以继续补充。' : '已回复，可以继续对话或描述要生成的成果。')
      } else {
      const imageRequest = intent.kind === 'image' || Boolean(env.IMAGE_MODEL_ID && previous?.model === env.IMAGE_MODEL_ID)
      const resolvedKind = imageRequest ? 'app' : intent.kind
      if (project.head && resolvedKind !== project.kind) throw new AppError(409, 'project_kind_locked', '当前项目类型与这次需求不匹配，请新建项目后再提交。')
      if (!project.head && resolvedKind !== project.kind) project = await store.setKind(project, resolvedKind)
      if (imageRequest && !env.IMAGE_MODEL_ID) throw new AppError(422, 'image_unavailable', IMAGE_UNAVAILABLE)
      if (imageRequest && project.kind !== 'app') throw new AppError(409, 'image_project', '请新建项目生成图片。')
      const task = intent.task
      const output = imageRequest ? '图片' : project.kind === 'content' ? '内容' : '网页应用'
      const current = previous
      const candidates = imageRequest ? [] : candidatesFor(config, mode, task)
      let selectedModel
      if (!imageRequest) {
        if (!candidates.length) throw new AppError(503, 'model_unconfigured', '此任务没有已配置的生成模型，请维护者检查模型路由。')
        selectedModel = await selectCandidate(config, mode, task, store)
        if (!selectedModel) throw new AppError(503, 'upstream_cooling', '候选模型正在恢复，请稍后再试。')
      }
      const taskLabel = imageRequest ? '图片生成' : TASKS[task]
      const kindLabel = KIND_LABELS[imageRequest ? 'image' : project.kind] || '交付物'
      progress('classified', `初筛结果：${kindLabel} · ${taskLabel}；判定依据：${intent.reason || intent.summary || '按完整需求判断交付目标'}`)
      if (imageRequest) await diagnostic('updateRun', diagnosticRunId, {
        model: env.IMAGE_MODEL_ID, provider: 'model91',
      })
      if (selectedModel) {
        const modelName = MODEL_LABELS[selectedModel.model] || selectedModel.model
        executionModelLabel = `${modelName} · ${PROVIDER_LABELS[selectedModel.provider] || selectedModel.provider}`
        await diagnostic('updateRun', diagnosticRunId, { model: selectedModel.model, provider: selectedModel.provider })
        progress('route', `第 2 步 · 为你选择最佳模型：${modelName} · ${PROVIDER_LABELS[selectedModel.provider] || selectedModel.provider}`)
      }
      lease = store.acquire
        ? await store.acquire(project, concurrency, (imageRequest ? 120000 : config.generationTimeout) + 30000)
        : localLease(project.id)
      progress('context', imageRequest ? '正在准备图片生成' : project.head ? `正在读取当前版本 · ${TASKS[task]}` : `正在准备${output}`)
      if (imageRequest) {
        const channel = config.providers.get('model91')
        if (!channel?.key) throw new AppError(503, 'model_unconfigured', '图片生成渠道尚未配置。')
        await store.charge(dailyBudget, totalBudget)
        progress('model', `正在生成图片 · ${env.IMAGE_MODEL_ID}`)
        const imagePrompt = previous?.model === env.IMAGE_MODEL_ID
          ? `上一版描述：${previous.summary}。新一版要求：${prompt.trim()}。请据此重新生成完整图片。`
          : prompt.trim()
        const imageAttemptId = randomUUID()
        await diagnostic('startAttempt', {
          id: imageAttemptId, runId: diagnosticRunId, stage: 'image', attemptNo: 1,
          provider: 'model91', model: env.IMAGE_MODEL_ID,
          requestExcerpt: redactDiagnosticText(JSON.stringify({ model: env.IMAGE_MODEL_ID, prompt: imagePrompt }), 20000),
        })
        let image
        try {
          image = await generateImage(channel, env.IMAGE_MODEL_ID, imagePrompt, async details => {
            await diagnostic('finishAttempt', imageAttemptId, { status: 'received', ...details })
          })
        } catch (error) {
          await diagnostic('finishAttempt', imageAttemptId, {
            status: 'failed', ...(error.diagnostics ?? {}), errorCode: error.code,
            errorMessage: redactDiagnosticText(error.message),
          })
          throw error
        }
        progress('save', '图片已返回，正在保存版本')
        saved = await detail(await store.save(project, prompt.trim(), image, lease.token))
      } else {
        const isContent = project.kind === 'content'
        const messages = isContent
          ? contentMessages(prompt.trim(), current?.markdown, history)
          : generationMessages(prompt.trim(), current?.html, history)
        const validate = isContent ? validateContent : validateHtml
        const remaining = { count: config.maxAttempts, deadline: performance.now() + config.generationTimeout }
        let attempts = 0
        const call = (messages, repair = false) => routedCompletion({
          config, mode, task, messages, remaining, pinned: selectedModel, health: store,
          maxTokens: isContent
            ? Math.min(config.maxTokens, task === 'planning' ? 6000 : 3500)
            : config.maxTokens,
          charge: () => store.charge(dailyBudget, totalBudget),
          async onAttempt(entry) {
            attempts++
            generationAttemptCount = attempts
            generationAttemptId = randomUUID()
            await diagnostic('startAttempt', {
              id: generationAttemptId, runId: diagnosticRunId,
              stage: repair ? 'repair' : 'generation', attemptNo: attempts,
              provider: entry.provider, model: entry.model,
              requestExcerpt: redactDiagnosticText(JSON.stringify({ model: entry.model, messages }), 20000),
            })
            const model = MODEL_LABELS[entry.model] || entry.model
            const action = repair ? `正在用 ${model} 修复结果` : attempts > 1 ? `仍用 ${model} 重试` : `正在调用 ${model}`
            const channel = PROVIDER_LABELS[entry.provider]
            progress('model', channel ? `${action} · ${channel}` : action)
          },
          async onFailure(entry, error, switching, details) {
            if (generationAttemptId) await diagnostic('finishAttempt', generationAttemptId, {
              status: 'failed', ...(details ?? {}), errorCode: error.code,
              errorMessage: redactDiagnosticText(error.message),
            })
            if (!details?.willRetry) return
            const message = error.code === 'upstream_empty' ? '模型返回空内容。' : error.message.replace('请稍后重试。', '')
            const retry = switching
              ? '正在尝试备用模型。'
              : `仍用 ${MODEL_LABELS[entry.model] || entry.model} 重试同一模型。`
            progress('retry', `${message}${retry}`)
          },
          onResponse: async (_entry, details) => {
            if (generationAttemptId) await diagnostic('finishAttempt', generationAttemptId, {
              status: details.empty ? 'empty' : 'received', ...details,
              responseExcerpt: redactDiagnosticText(details.responseExcerpt),
            })
          },
        })
        const first = await call(messages)
        let result = first
        progress('validate', `模型已返回，正在检查${output}格式`)
        let validated = validate(first)
        if (validated.issue && remaining.count > 0) {
          progress('repair', `结果检查发现问题，正在用同一生成模型 ${MODEL_LABELS[selectedModel.model] || selectedModel.model} 修复：${validated.issue}`)
          result = await call(repairMessages(messages, first, validated.issue, isContent ? 'Markdown' : 'HTML'), true)
          progress('validate', `正在检查重新生成的${output}格式`)
          validated = validate(result)
        }
        if (validated.issue) {
          if (candidates.length > 1) await coolCandidate(store, selectedModel)
          const reason = String(validated.issue).replace(/\s+/g, ' ').slice(0, 240)
          throw new AppError(502, 'invalid_output', project.head
            ? `生成结果未通过格式检查：${reason} 当前版本仍可使用且已保留，需求也已保留；可补充要求后重试。`
            : `生成结果未通过格式检查：${reason} 需求已保留；可补充要求后重试。`)
        }
        progress('save', '格式检查通过，正在保存版本')
        saved = await detail(await store.save(project, prompt.trim(), { ...result, ...validated }, lease.token))
      }
      }
    } catch (error) {
      let reportedError = error
      if (error.code === 'upstream_empty' && executionModelLabel) {
        const output = project.head ? '修改' : '生成'
        const preserved = project.head ? '当前版本已保留。' : ''
        const message = `${executionModelLabel} 连续 ${generationAttemptCount || 1} 次没有返回正文，本次${output}未保存。${preserved}重新提交会作为新任务重新初筛和路由。`
        reportedError = new AppError(error.status, error.code, message, error.retryable)
      }
      failure = reportedError instanceof AppError
        ? { code: reportedError.code, message: reportedError.message }
        : { code: 'internal', message: '工作台处理失败，请稍后重试。' }
      if (!(reportedError instanceof AppError)) console.error('Streaming generation failed.', reportedError.name)
      if (!wantsProgress || !res.headersSent) throw reportedError
    } finally {
      try {
        await lease?.release()
      } catch (error) {
        console.error('Generation lease release failed.', error.name)
      }
      await diagnostic('updateRun', diagnosticRunId, {
        status: saved ? 'succeeded' : 'failed', errorCode: failure?.code ?? null,
        errorMessage: failure ? redactDiagnosticText(failure.message) : null,
        versionId: saved?.active?.id ?? null, durationMs: Date.now() - diagnosticStartedAt,
        finishedAt: Date.now(),
      })
    }
    if (wantsProgress) {
      res.end(JSON.stringify(failure ? { type: 'error', ...failure } : { type: 'result', data: saved }) + '\n')
    } else {
      res.json(saved)
    }
  })

  api.post('/projects/:id/rollback', async (req, res) => {
    const project = await requireProject(req)
    if (running.has(project.id)) throw new AppError(409, 'project_busy', '请等待当前生成完成后再恢复版本。')
    const { versionId, head } = req.body ?? {}
    const target = integerId(versionId) && await store.version(project.id, versionId)
    if (!target) throw new AppError(404, 'version_missing', '当前项目没有这个版本。')
    res.json(await detail(await store.rollback(project, target, head)))
  })

  api.post('/projects/:id/preview', async (req, res) => {
    const project = await requireProject(req)
    if (project.kind === 'content') throw new AppError(409, 'content_preview', '内容项目可直接查看 Markdown。')
    const { versionId, state, bridgeId } = req.body ?? {}
    if (!/^[a-f0-9-]{36}$/.test(bridgeId || '') || !state || typeof state !== 'object' || Array.isArray(state)
        || Buffer.byteLength(JSON.stringify(state)) > stateSize || Object.values(state).some(value => typeof value !== 'string')) {
      throw new AppError(400, 'invalid_preview', '预览存储超限或格式有误。')
    }
    const version = integerId(versionId) && await store.version(project.id, versionId)
    if (!version) throw new AppError(404, 'version_missing', '未找到需要预览的版本。')
    res.json({ markup: previewMarkup(version.html, state, bridgeId) })
  })

  api.use((req, res, next) => next(new AppError(404, 'api_missing', '接口不存在。')))
  api.use((error, req, res, next) => {
    if (res.headersSent) return next(error)
    if (error instanceof AppError) return res.status(error.status).json({ code: error.code, message: error.message })
    if (error.type === 'entity.too.large') return res.status(413).json({ code: 'body_limit', message: '请求内容超过大小上限。' })
    if (error.type === 'entity.parse.failed') return res.status(400).json({ code: 'body_invalid', message: '请求格式不正确。' })
    console.error('API request failed.', error.name)
    return res.status(500).json({ code: 'internal', message: '工作台处理失败，请稍后重试。' })
  })

  return app
}

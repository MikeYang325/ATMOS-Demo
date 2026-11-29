import React, { useCallback, useEffect, useState } from 'react'
import { Activity, ArrowLeft, ArrowRight, LogOut, LockKeyhole, RefreshCw, Search, ShieldCheck } from 'lucide-react'
import './admin.css'

const statusLabel = { running: '运行中', succeeded: '成功', failed: '失败' }
const stageLabel = { entry: '需求理解', classifier: '生成任务初筛', generation: '成果生成', image: '图片生成' }
const attemptStatusLabel = { running: '进行中', received: '已返回', empty: '空响应', failed: '失败' }
const kindLabel = { app: '网页应用', content: '文字内容', image: '图片', conversation: '普通对话', clarify: '需求澄清' }
const taskLabel = { none: '无需生成', writing: '文字写作', planning: '内容规划', build: '应用生成', build_complex: '复杂应用生成', revision: '应用修改', revision_complex: '复杂应用修改' }
const providerLabel = value => value === 'model91' ? '模型服务' : value === 'workers-ai' ? 'Cloudflare Workers AI' : value || '—'
const time = value => value ? new Date(Number(value)).toLocaleString('zh-CN', { hour12: false }) : '—'
const duration = value => value == null ? '—' : value < 1000 ? `${value} ms` : `${(value / 1000).toFixed(1)} s`

async function adminRequest(path, init = {}) {
  const response = await fetch(`/api/admin${path}`, {
    credentials: 'same-origin',
    ...init,
    headers: { 'X-Forma-Request': '1', ...(init.body && { 'Content-Type': 'application/json' }), ...init.headers },
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw Object.assign(new Error(body.message || '管理后台请求失败。'), { code: body.code, status: response.status })
  return body
}

export default function AdminDashboard() {
  const [session, setSession] = useState(null)
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState('all')
  const [model, setModel] = useState('')
  const [offset, setOffset] = useState(0)
  const [runs, setRuns] = useState([])
  const [total, setTotal] = useState(0)
  const [selected, setSelected] = useState(null)
  const [loading, setLoading] = useState(false)
  const pageSize = 30

  const loadRuns = useCallback(async (nextOffset = offset) => {
    setLoading(true)
    try {
      const params = new URLSearchParams({ q: query, status, model, limit: String(pageSize), offset: String(nextOffset) })
      const data = await adminRequest(`/runs?${params}`)
      setRuns(data.runs)
      setTotal(data.total)
      setOffset(nextOffset)
      if (selected && !data.runs.some(run => run.id === selected.id)) setSelected(null)
    } catch (failure) {
      setError(failure.message)
      if (failure.status === 401) setSession({ configured: true, authenticated: false })
    } finally {
      setLoading(false)
    }
  }, [offset, query, status, model, selected])

  useEffect(() => {
    let active = true
    adminRequest('/session').then(value => {
      if (!active) return
      setSession(value)
      if (value.authenticated) loadRuns(0)
    }).catch(failure => { if (active) setError(failure.message) })
    return () => { active = false }
  }, [])

  async function login(event) {
    event.preventDefault()
    setError('')
    try {
      await adminRequest('/login', { method: 'POST', body: JSON.stringify({ password }) })
      setPassword('')
      setSession({ configured: true, authenticated: true })
      await loadRuns(0)
    } catch (failure) {
      setError(failure.message)
    }
  }

  async function logout() {
    await adminRequest('/logout', { method: 'POST' }).catch(() => {})
    setSession({ configured: true, authenticated: false })
    setRuns([])
    setSelected(null)
  }

  async function openRun(run) {
    setSelected({ ...run, loading: true })
    try { setSelected(await adminRequest(`/runs/${run.id}`)) }
    catch (failure) { setError(failure.message); setSelected(null) }
  }

  if (!session) return <main className="admin-login"><section className="admin-login-card"><div className="admin-mark"><Activity size={22} /></div><h1>Forma 监控后台</h1><p>正在检查后台会话…</p></section></main>
  if (!session.configured) return <main className="admin-login"><section className="admin-login-card"><div className="admin-mark"><LockKeyhole size={22} /></div><h1>后台尚未启用</h1><p>先在 Cloudflare Worker 中配置 <code>FORMA_ADMIN_PASSWORD</code> Secret（至少 24 个字符），再登录查看生成记录。</p><a className="admin-back-link" href="/">返回工作台</a></section></main>
  if (!session.authenticated) return <main className="admin-login"><section className="admin-login-card"><div className="admin-mark"><ShieldCheck size={22} /></div><h1>Forma 监控后台</h1><p>仅维护者可查看访客提交的需求和模型请求内容。</p>
    {error && <div className="admin-error" role="alert">{error}</div>}
    <form onSubmit={login}><label htmlFor="admin-password">管理员密码</label><input id="admin-password" autoComplete="current-password" type="password" value={password} onChange={event => setPassword(event.target.value)} required /><button className="admin-primary" type="submit">登录后台</button></form>
    <a className="admin-back-link" href="/">返回工作台</a>
  </section></main>

  return <main className="admin-shell">
    <header className="admin-topbar"><div><div className="admin-mark small"><Activity size={17} /></div><div><h1>Forma 监控后台</h1><p>生成请求、模型调用和版本结果</p></div></div><nav><a href="/">返回工作台</a><button onClick={() => loadRuns(0)} disabled={loading} aria-label="刷新记录"><RefreshCw size={16} />刷新</button><button onClick={logout}><LogOut size={16} />退出</button></nav></header>
    {error && <div className="admin-error page-error" role="alert">{error}<button onClick={() => setError('')} aria-label="关闭">×</button></div>}
    <div className="admin-content">
      <section className="admin-list-panel">
        <div className="admin-section-heading"><div><h2>生成任务</h2><p>{total} 条记录 · 默认保留 30 天</p></div><span className="admin-live"><i />D1</span></div>
        <form className="admin-filters" onSubmit={event => { event.preventDefault(); setSelected(null); loadRuns(0) }}>
          <label className="admin-search"><Search size={16} /><input aria-label="搜索需求、项目或任务 ID" placeholder="搜索提交内容、项目 ID、任务 ID" value={query} onChange={event => setQuery(event.target.value)} /></label>
          <select aria-label="按状态筛选" value={status} onChange={event => setStatus(event.target.value)}><option value="all">所有状态</option><option value="running">运行中</option><option value="succeeded">成功</option><option value="failed">失败</option></select>
          <input aria-label="按模型筛选" placeholder="模型 ID" value={model} onChange={event => setModel(event.target.value)} />
          <button type="submit" className="admin-primary"><Search size={15} />筛选</button>
        </form>
        <div className="admin-runs">
          {loading && !runs.length ? <div className="admin-empty">正在读取任务…</div> : runs.length ? runs.map(run => <button key={run.id} className={`admin-run ${selected?.id === run.id ? 'selected' : ''}`} onClick={() => openRun(run)}>
            <div className="admin-run-top"><span className={`admin-status ${run.status}`}>{statusLabel[run.status] || run.status}</span><time>{time(run.started_at)}</time></div>
            <strong>{run.prompt}</strong>
            <div className="admin-run-meta"><span>{run.model || run.classifier_model || '模型待定'}</span><span>{kindLabel[run.kind] || '未分类'} · {taskLabel[run.task] || '—'}</span><span>{duration(run.duration_ms)}</span></div>
          </button>) : <div className="admin-empty">没有匹配的任务记录。</div>}
        </div>
        <div className="admin-pagination"><button disabled={offset === 0 || loading} onClick={() => loadRuns(Math.max(0, offset - pageSize))}><ArrowLeft size={15} />上一页</button><span>{total ? `${offset + 1}–${Math.min(offset + runs.length, total)} / ${total}` : '0 条'}</span><button disabled={offset + pageSize >= total || loading} onClick={() => loadRuns(offset + pageSize)}>下一页<ArrowRight size={15} /></button></div>
      </section>
      <section className="admin-detail-panel">
        {!selected ? <div className="admin-detail-empty"><Activity size={25} /><h2>选择一条任务</h2><p>查看提交内容、模型请求和对应响应摘要。</p></div>
          : selected.loading ? <div className="admin-detail-empty">正在读取任务详情…</div>
          : <>
            <div className="admin-section-heading"><div><span className={`admin-status ${selected.status}`}>{statusLabel[selected.status] || selected.status}</span><h2>任务详情</h2><code>{selected.id}</code></div><button onClick={() => setSelected(null)} aria-label="关闭详情">×</button></div>
            <dl className="admin-run-facts"><div><dt>提交时间</dt><dd>{time(selected.started_at)}</dd></div><div><dt>耗时 / 版本</dt><dd>{duration(selected.duration_ms)} · {selected.version_id ? `#${selected.version_id}` : '未保存'}</dd></div><div><dt>需求分类</dt><dd>{kindLabel[selected.kind] || selected.kind || '—'} · {taskLabel[selected.task] || selected.task || '—'}</dd></div><div><dt>执行模型</dt><dd>{selected.provider ? `${providerLabel(selected.provider)} · ` : ''}{selected.model || '—'}</dd></div><div><dt>初筛模型</dt><dd>{selected.classifier_provider ? `${providerLabel(selected.classifier_provider)} · ` : ''}{selected.classifier_model || '—'}</dd></div><div><dt>判定理由</dt><dd>{selected.reason || '—'}</dd></div></dl>
            {selected.error_message && <div className="admin-error">{selected.error_code}: {selected.error_message}</div>}
            <section className="admin-prompt"><h3>用户提交内容</h3><pre>{selected.prompt}</pre></section>
            <div className="admin-attempt-list"><h3>模型调用 · {selected.attempts?.length || 0}</h3>{selected.attempts?.map(attempt => <article className="admin-attempt" key={attempt.id}>
              <div className="admin-attempt-heading"><strong>{stageLabel[attempt.stage] || attempt.stage} · {attempt.model || '—'}</strong><span className={`admin-status ${attempt.status === 'failed' || attempt.status === 'empty' ? 'failed' : attempt.status === 'running' ? 'running' : 'succeeded'}`}>{attemptStatusLabel[attempt.status] || attempt.status}</span></div>
              <dl className="admin-attempt-facts"><div><dt>渠道 / HTTP</dt><dd>{providerLabel(attempt.provider)} · {attempt.upstream_status ?? '无响应'}</dd></div><div><dt>结束原因 / 输入与输出 token</dt><dd>{attempt.finish_reason || '—'} · {attempt.input_tokens ?? '—'} / {attempt.output_tokens ?? '—'}</dd></div><div><dt>耗时 / 错误</dt><dd>{duration(attempt.duration_ms)} · {attempt.error_code || attempt.upstream_code || '—'}</dd></div></dl>
              {attempt.error_message && <p className="admin-attempt-error">{attempt.error_message}</p>}
              <details><summary>查看发送给模型的请求摘要（最多 20 KB）</summary><pre>{attempt.request_excerpt || '无请求摘要'}</pre></details>
              <details><summary>查看模型响应摘要（最多 4 KB）</summary><pre>{attempt.response_excerpt || '无响应摘要'}</pre></details>
            </article>)}</div>
          </>}
      </section>
    </div>
    <footer className="admin-footer">仅维护者可访问 · 用户输入和模型响应片段会保存于 D1；请勿转发包含敏感信息的截图。</footer>
  </main>
}


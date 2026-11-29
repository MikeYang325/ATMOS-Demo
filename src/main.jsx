import React, { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { remarkTextArrows } from './markdown.js'
import {
  AppWindow, ArrowUp, Braces, Check, ChevronDown, Code2, Copy, Download, FileText, Folder, History,
  Home, LayoutDashboard, LoaderCircle, Menu, Monitor, Plus, RotateCcw, Smartphone, Sparkles, X,
  ArrowLeft, Eye, Maximize2, Minimize2, PanelLeftClose, PanelLeftOpen, Search, Sun, Moon,
} from 'lucide-react'
import './styles.css'
import { appendProgress, request } from './progress.js'
import { submitsOnEnter } from './keyboard.js'
import { safeContentUrl } from './linkSafety.js'
import { clearPendingDraft, rememberPendingDraft, restorePendingDraft } from './pending.js'
import AdminDashboard from './admin.jsx'

const THEMES = { system: '跟随系统', light: '浅色模式', dark: '深色模式' }
const STARTER_PROMPTS = [
  { title: '倒计时', description: '可开始、暂停和重置', icon: '⏱', prompt: '帮我做一个简单的网页倒计时，可以设置分钟和秒数，开始、暂停、继续和重置。倒计时结束时显示提示。' },
  { title: '分类待办', description: '添加任务并标记完成', icon: '✓', prompt: '帮我做一个带分类的待办清单网页，可以添加任务、标记完成、筛选分类和删除任务，刷新后保留任务。' },
  { title: '旅行攻略', description: '按天安排的实用行程', icon: '✈', prompt: '写一份北京三日旅行攻略，按天安排景点、交通和餐饮建议，最后列出出行注意事项。请标明需要出发前核实的信息。' },
  { title: '学习计划', description: '清晰的每周学习安排', icon: '▣', prompt: '帮我制定一份七天的英语口语学习计划，每天安排目标、练习内容和预计用时，适合初学者。' },
]

function ProcessTimeline({ steps, busy, failed }) {
  const [elapsed, setElapsed] = useState(0)
  const [expanded, setExpanded] = useState(true)
  useEffect(() => {
    if (!busy) return
    const start = Date.now()
    setElapsed(0)
    const timer = setInterval(() => setElapsed(Math.floor((Date.now() - start) / 1000)), 1000)
    return () => clearInterval(timer)
  }, [busy])
  if (!steps.length) return null
  return <section className="process" aria-label="工作过程">
    <button type="button" className="process-heading" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
      <span>{busy ? <LoaderCircle className="spin" size={15} /> : failed ? <X size={15} /> : <Check size={15} />}工作过程</span>
      <small>{busy ? `${elapsed} 秒` : failed ? '未完成' : '已完成'}<ChevronDown size={14} /></small>
    </button>
    {expanded && <ol>{steps.map((step, index) => {
      const last = index === steps.length - 1
      return <li key={index} data-phase={step.phase}>
        {last && busy ? <LoaderCircle className="spin" size={15} /> : last && failed ? <X size={15} /> : <Check size={15} />}
        <span>{step.message}</span>
      </li>
    })}</ol>}
    <span className="sr-only" role="status">{steps.at(-1).message}</span>
  </section>
}

function SubmittedPrompt({ pending, failedDraft }) {
  if (!pending && !failedDraft) return null
  return <div className="message user submitted-prompt">
    <div className="message-caption">{pending ? '你 · 已发送' : '你 · 未保存'}</div>
    <div className="bubble">{pending || failedDraft}</div>
  </div>
}

function currentPage() {
  const project = location.hash.match(/^#project\/([a-f0-9-]{36})$/i)?.[1]
  if (project) return { section: 'editor', project }
  return { section: location.hash === '#projects' ? 'projects' : 'home' }
}

function ProjectTiles({ projects, openProject, busy, jobs }) {
  return <div className="project-tiles">{projects.map(project =>
    <button key={project.id} onClick={() => openProject(project.id)} disabled={Boolean(busy)} className="project-tile">
      <span className="tile-icon purple">{project.kind === 'content' ? <FileText size={19} /> : <AppWindow size={19} />}</span>
      <strong title={project.name}>{project.name}</strong>
      {jobs[project.id]?.status === 'running'
        ? <small className="project-running"><LoaderCircle size={13} className="spin" />正在处理 · {jobs[project.id].steps.at(-1)?.message || '排队中'}</small>
        : jobs[project.id]?.status === 'failed'
        ? <small>上次生成未完成</small>
        : <small>{new Date(project.updated_at).toLocaleDateString('zh-CN')}</small>}
    </button>)}</div>
}

function localRead(key, fallback) {
  try { return localStorage.getItem(key) ?? fallback } catch { return fallback }
}

function localWrite(key, value) {
  try { localStorage.setItem(key, value); return true } catch { return false }
}

const PREVIEW_ISSUES = {
  runtime: { label: '应用运行出错', request: '应用预览运行出错。请检查并修复 JavaScript 错误，保留现有功能。' },
  overflow: { label: '预览检测到内容横向溢出', request: '应用预览中有内容横向溢出。请修复布局，并检查动态数值显示和 320px 窄屏。' },
}

function Preview({ projectId, versionId, device, onRepair, repairDisabled }) {
  const [markup, setMarkup] = useState('')
  const [error, setError] = useState('')
  const [issues, setIssues] = useState({})
  const [issueDetails, setIssueDetails] = useState({})
  const frame = useRef(null)
  const issueKey = issues.runtime ? 'runtime' : issues.overflow ? 'overflow' : ''
  const issue = PREVIEW_ISSUES[issueKey]

  useEffect(() => {
    let current = true
    const bridgeId = crypto.randomUUID()
    const key = `forma:app:${projectId}`
    let state = {}
    try { state = JSON.parse(localRead(key, '{}')) } catch { /* Recover from invalid local state. */ }
    function receive(event) {
      if (event.source !== frame.current?.contentWindow || event.origin !== 'null' || event.data?.bridgeId !== bridgeId) return
      if (event.data.type === 'forma:preview-check' && Object.hasOwn(PREVIEW_ISSUES, event.data.issue)
          && typeof event.data.active === 'boolean') {
        setIssues(previous => ({ ...previous, [event.data.issue]: event.data.active }))
        const detail = typeof event.data.detail === 'string' && event.data.detail.length <= 200 ? event.data.detail : ''
        setIssueDetails(previous => ({ ...previous, [event.data.issue]: event.data.active ? detail : '' }))
        return
      }
      if (event.data.type !== 'forma:storage') return
      const next = event.data.data
      if (!next || typeof next !== 'object' || Array.isArray(next) || Object.values(next).some(value => typeof value !== 'string')) return
      const serialized = JSON.stringify(next)
      if (new TextEncoder().encode(serialized).length <= 64 * 1024 && !localWrite(key, serialized)) {
        setError('浏览器存储不可用，当前预览的应用数据可能无法保留。')
      }
    }
    addEventListener('message', receive)
    request(`/projects/${projectId}/preview`, { versionId, state, bridgeId })
      .then(data => { if (current) setMarkup(data.markup) })
      .catch(failure => { if (current) setError(failure.message) })
    return () => { current = false; removeEventListener('message', receive) }
  }, [projectId, versionId])

  return <div className={`preview-surface ${device}`}>
    {error && <div role="alert" className="notice error">{error}</div>}
    {issue && <div role="status" className="notice preview-notice">
      <span>{issue.label}{issueDetails[issueKey] && <small className="preview-issue-detail">{issueDetails[issueKey]}</small>}</span>
      <button type="button" className="outline-button" disabled={repairDisabled} onClick={() => onRepair(
        issue.request + (issueDetails[issueKey] ? `\n浏览器错误详情：${issueDetails[issueKey]}` : ''),
      )}>填入修复要求</button>
    </div>}
    {markup
      ? <iframe ref={frame} sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer" title="应用交互预览" srcDoc={markup} />
      : !error && <div className="center-label"><LoaderCircle className="spin" size={18} /> 正在加载预览</div>}
  </div>
}


function App() {
  const [section, setSection] = useState(() => currentPage().section)
  const [workspace, setWorkspace] = useState(null)
  const [detail, setDetail] = useState(null)
  const [prompt, setPrompt] = useState('')
  const [jobs, setJobs] = useState({})
  const [starting, setStarting] = useState(false)
  const [pane, setPane] = useState('preview')
  const [mobilePane, setMobilePane] = useState('preview')
  const [device, setDevice] = useState('desktop')
  const [previewRevision, setPreviewRevision] = useState(0)
  const [showHistory, setShowHistory] = useState(false)
  const [sidebar, setSidebar] = useState(false)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [theme, setTheme] = useState(() => {
    const saved = localRead('forma:theme', 'system')
    return Object.hasOwn(THEMES, saved) ? saved : 'system'
  })
  const [systemDark, setSystemDark] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches)
  const [compact, setCompact] = useState(() => localRead('forma:compact-sidebar', 'false') === 'true')
  const [focused, setFocused] = useState(false)
  const [viewing, setViewing] = useState(null)
  const [query, setQuery] = useState('')
  const [projectFilter, setProjectFilter] = useState('all')
  const [copyStatus, setCopyStatus] = useState('')
  const input = useRef(null)
  const messages = useRef(null)

  function useDetail(data) {
    setDetail(data)
    if (data) {
      localWrite('forma:active-project', data.project.id)
      setWorkspace(previous => ({
        ...previous,
        projects: [data.project, ...previous.projects.filter(project => project.id !== data.project.id)],
      }))
    }
  }

  function restoreFailedDraft(data) {
    const projectId = data?.project?.id
    if (!projectId) return
    const draft = restorePendingDraft(projectId, data.project.head)
    if (!draft) return
    setJobs(previous => previous[projectId]?.status === 'running' ? previous : ({
      ...previous,
      [projectId]: {
        status: 'failed',
        prompt: draft,
        error: '刷新后未能确认上次需求是否保存。请核对当前版本，再决定是否重新编辑。',
        steps: [{ phase: 'error', message: '上次需求尚未确认保存，当前版本已保留。' }],
      },
    }))
  }

  function navigate(next, project) {
    const hash = next === 'editor' ? `#project/${project}` : next === 'projects' ? '#projects' : ''
    if (location.hash !== hash) window.history.pushState(null, '', `${location.pathname}${location.search}${hash}`)
    setSection(next)
  }

  async function bootstrap() {
    setError('')
    setBusy('loading')
    try {
      const data = await request('/workspace')
      setWorkspace(data)
      const page = currentPage()
      setSection(page.section)
      const project = page.project ? await request(`/projects/${page.project}`) : null
      setDetail(project)
      if (project) restoreFailedDraft(project)
      else {
        const draft = restorePendingDraft('new', null)
        if (draft) {
          setPrompt(draft)
          setError('上次新建项目请求未完成，需求已恢复。核对后可再次提交。')
        }
      }
    } catch (failure) {
      setError(failure.message)
    } finally {
      setBusy('')
    }
  }

  useEffect(() => {
    bootstrap()
    window.addEventListener('popstate', bootstrap)
    return () => window.removeEventListener('popstate', bootstrap)
  }, [])
  useEffect(() => { if (messages.current) messages.current.scrollTop = messages.current.scrollHeight }, [detail, jobs, busy])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    localWrite('forma:theme', theme)
  }, [theme])
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)')
    const update = event => setSystemDark(event.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])
  useEffect(() => { localWrite('forma:compact-sidebar', String(compact)) }, [compact])
  useEffect(() => {
    const exit = event => { if (event.key === 'Escape') { setFocused(false); setShowHistory(false) } }
    addEventListener('keydown', exit)
    return () => removeEventListener('keydown', exit)
  }, [])

  const active = viewing || detail?.active
  const currentJob = detail?.project.id ? jobs[detail.project.id] : null
  const jobRunning = currentJob?.status === 'running'
  const jobSteps = currentJob?.steps ?? []
  const jobPending = jobRunning ? currentJob.prompt : ''
  const failedDraft = currentJob?.status === 'failed' ? currentJob.prompt : ''
  const visibleError = currentJob?.status === 'failed' ? currentJob.error : error
  const maxConcurrent = workspace?.maxConcurrentGenerations ?? 0
  const runningJobs = Object.values(jobs).filter(job => job.status === 'running').length
  const atConcurrencyLimit = maxConcurrent > 0 && runningJobs + Number(starting) >= maxConcurrent
  const isContent = detail?.project.kind === 'content'
  const imageData = active?.html?.match(/<img alt="生成图片" src="(data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+)">/)?.[1]
  const isImage = Boolean(imageData)
  const routes = workspace?.models.routes.economy ?? []
  const versionLabel = active ? `v${active.number}` : '等待生成'
  const projects = workspace?.projects.filter(project => project.head || project.has_messages || jobs[project.id]) ?? []
  const dashboard = section !== 'editor'
  const filteredProjects = projects.filter(project => project.name.toLowerCase().includes(query.trim().toLowerCase()) && (projectFilter === 'all' || project.kind === projectFilter))

  async function openProject(id) {
    setMobilePane('preview')
    setViewing(null)
    setFocused(false)
    setError('')
    setBusy('loading')
    try {
      const project = await request(`/projects/${id}`)
      useDetail(project)
      restoreFailedDraft(project)
      navigate('editor', id)
      setPrompt('')
      setSidebar(false)
      setShowHistory(false)
      setPane('preview')
      setCopyStatus('')
    } catch (failure) { setError(failure.message) } finally { setBusy('') }
  }

  function newDraft() {
    clearPendingDraft('new')
    setViewing(null)
    setFocused(false)
    navigate('home')
    setDetail(null)
    setPrompt('')
    setError('')
    setSidebar(false)
    setShowHistory(false)
    setPane('preview')
    setCopyStatus('')
    requestAnimationFrame(() => input.current?.focus())
  }

  function showProjects() {
    navigate('projects')
    setSidebar(false)
    setError('')
  }

  async function generate(event) {
    event.preventDefault()
    if (busy || starting || jobRunning || !prompt.trim()) return
    const text = prompt.trim()
    if (dashboard) rememberPendingDraft('new', text, null)
    setStarting(true)
    setViewing(null)
    setMobilePane('conversation')
    setError('')
    setPrompt('')
    const kind = dashboard ? 'app' : detail?.project.kind || 'app'
    setPane('preview')
    setCopyStatus('')
    let projectId = dashboard ? null : detail?.project.id
    let expectedHead = dashboard ? null : detail?.project.head
    try {
      const reusable = dashboard && workspace.projects.find(project => !project.head
        && !project.has_messages && !jobs[project.id] && (project.kind || 'app') === kind)
      const existing = dashboard ? (reusable && await request(`/projects/${reusable.id}`)) : detail
      const current = existing || await request('/projects', { kind })
      projectId = current.project.id
      expectedHead = current.project.head
      clearPendingDraft('new')
      rememberPendingDraft(projectId, text, current.project.head)
      // The first visible work step must come from the server-side model
      // classifier. Avoid presenting a client placeholder as if any local
      // rule had already analyzed or routed the request.
      const initialSteps = []
      setJobs(previous => ({ ...previous, [projectId]: { status: 'running', prompt: text, steps: initialSteps, error: '' } }))
      useDetail(current)
      navigate('editor', projectId)
      setSidebar(false)
      setStarting(false)
      const result = await request(`/projects/${projectId}/generate`, {
        prompt: text, mode: 'economy', head: current.project.head,
      }, step => {
        setJobs(previous => ({
          ...previous,
          [projectId]: { ...previous[projectId], steps: appendProgress(previous[projectId]?.steps, step) },
        }))
      })
      clearPendingDraft(projectId)
      if (result.conversation) {
        setJobs(previous => ({
          ...previous,
          [projectId]: { ...previous[projectId], status: 'done', error: '',
            steps: [...(previous[projectId]?.steps ?? []), { phase: 'done', message: '已回复，可以继续对话。' }] },
        }))
        useDetail(result)
        setMobilePane('conversation')
        return
      }
      setJobs(previous => ({
        ...previous,
        [projectId]: { ...previous[projectId], status: 'done', error: '', steps: [...(previous[projectId]?.steps ?? []), { phase: 'done', message: `已保存版本 v${result.active.number}` }] },
      }))
      setWorkspace(previous => previous && ({
        ...previous,
        projects: [result.project, ...previous.projects.filter(project => project.id !== projectId)],
      }))
      if (location.hash === `#project/${projectId}`) {
        useDetail(result)
        setMobilePane('preview')
        navigate('editor', projectId)
      }
    } catch (failure) {
      if (projectId && failure.connectionInterrupted) {
        let run
        let latest
        try {
          if (failure.runId) run = await request(`/projects/${projectId}/runs/${failure.runId}`)
          latest = await request(`/projects/${projectId}`)
        } catch { /* Keep the original connection error when status lookup is also unavailable. */ }
        if (run?.status === 'succeeded' && latest) {
          clearPendingDraft(projectId)
          setJobs(previous => ({ ...previous, [projectId]: {
            ...previous[projectId], status: 'done', error: '',
            steps: [...(previous[projectId]?.steps ?? []), { phase: 'done', message: '连接中断后已确认服务端保存成功。' }],
          } }))
          if (location.hash === `#project/${projectId}`) useDetail(latest)
          return
        }
        const stage = { entry: '理解需求', classifier: '初筛', generation: '生成', repair: '修复', image: '图片生成' }[run?.stage]
        const reason = run?.status === 'failed'
          ? `${run.errorMessage || '服务端任务失败。'}${latest?.project.head === expectedHead ? ' 未保存新版本，原版本已保留。' : ''}`
          : `${run?.outputTruncated ? '首次输出达到 token 上限。' : ''}${stage ? `最后进行到${stage}阶段。` : failure.lastMessage ? `最后收到：${failure.lastMessage}。` : ''}连接已中断，服务端结果尚未确认。${latest?.project.head === expectedHead ? '目前未见新版本；请稍后刷新项目，再决定是否重试。' : '请刷新项目确认当前版本。'}`
        failure = new Error(`${reason}${failure.runId ? ` 任务 ID：${failure.runId}` : ''}`)
        if (latest && location.hash === `#project/${projectId}`) useDetail(latest)
      }
      if (projectId) setJobs(previous => ({
        ...previous,
        [projectId]: { ...previous[projectId], status: 'failed', error: failure.message,
          steps: [...(previous[projectId]?.steps ?? []), { phase: 'error', message: `${dashboard ? '生成未保存' : '修改未保存'}：${failure.message}` }] },
      }))
      else setError(failure.message)
    } finally {
      setStarting(false)
    }
  }

  function fillRepair(requestText) {
    setMobilePane('conversation')
    setPrompt(previous => {
      if (!previous.trim()) return requestText
      const combined = `${previous.trimEnd()}\n${requestText}`
      return combined.length <= (workspace?.maxPrompt ?? 2000) && !previous.includes(requestText) ? combined : previous
    })
    input.current?.focus()
  }

  async function rollback(versionId) {
    if (jobRunning) return
    setError('')
    setBusy('rollback')
    setCopyStatus('')
    try {
      const result = await request(`/projects/${detail.project.id}/rollback`, { versionId, head: detail.project.head })
      useDetail(result)
      setMobilePane('preview')
      setShowHistory(false)
      setViewing(null)
      setPane('preview')
    } catch (failure) { setError(failure.message) } finally { setBusy('') }
  }

  async function inspectVersion(versionId) {
    if (busy) return
    setMobilePane('preview')
    if (versionId === detail.project.head) { setViewing(null); setShowHistory(false); setPane('preview'); return }
    setBusy('version')
    setError('')
    try {
      const data = await request(`/projects/${detail.project.id}/versions/${versionId}`)
      setViewing(data.version)
      setShowHistory(false)
      setPane('preview')
      setCopyStatus('')
    } catch (failure) { setError(failure.message) } finally { setBusy('') }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(isContent ? active.markdown : active.html)
      setCopyStatus('已复制')
    } catch {
      setCopyStatus('复制失败，可使用下载按钮')
    }
  }

  function download() {
    if (isImage) {
      const link = document.createElement('a')
      link.href = imageData
      link.download = `forma-v${active.number}.${imageData.startsWith('data:image/png') ? 'png' : imageData.startsWith('data:image/webp') ? 'webp' : 'jpg'}`
      link.click()
      return
    }
    const url = URL.createObjectURL(new Blob([isContent ? active.markdown : active.html], { type: 'application/octet-stream' }))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `forma-v${active.number}.${isContent ? 'md' : 'html'}`
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const dark = theme === 'dark' || (theme === 'system' && systemDark)
  const themeAction = dark ? '切换至浅色模式' : '切换至深色模式'
  const themeControl = <button type="button" className="icon-button theme-switch" title={themeAction} aria-label={themeAction}
    onClick={() => setTheme(dark ? 'light' : 'dark')}>{dark ? <Sun size={17} /> : <Moon size={17} />}</button>

  const composer = <div className="composer">
    {visibleError && <div role="alert" className="notice error">{visibleError}
      {!workspace && <button className="outline-button" onClick={bootstrap}>重试连接</button>}
      {failedDraft && <button className="outline-button" disabled={Boolean(busy) || starting || Boolean(prompt.trim())} onClick={() => {
        setPrompt(failedDraft)
        if (detail?.project.id) setJobs(previous => ({ ...previous, [detail.project.id]: { ...previous[detail.project.id], status: 'done', error: '' } }))
        setError('')
        input.current?.focus()
      }}>重新编辑</button>}
    </div>}
    {atConcurrencyLimit && <div className="notice">已有 {runningJobs} 个项目正在生成；当前并发上限为 {maxConcurrent}，完成一个后可继续。</div>}
    {workspace && !routes.length && <div className="notice">暂无可用的成果生成模型。你仍可继续对话；生成成果前需维护者配置模型。</div>}
    <form onSubmit={generate} className="prompt-box">
      <textarea ref={input} aria-label="描述需求" disabled={Boolean(busy) || starting || jobRunning} maxLength={workspace?.maxPrompt ?? 2000}
        value={prompt} onChange={event => setPrompt(event.target.value)}
        onKeyDown={event => { if (submitsOnEnter(event.nativeEvent)) { event.preventDefault(); event.currentTarget.form.requestSubmit() } }} />
      <div className="prompt-actions">
        <button type="submit" className="send" aria-label={active ? '发送修改' : '发送'} title={active ? '发送修改' : '发送'}
          disabled={!prompt.trim() || Boolean(busy) || starting || jobRunning}>{starting || jobRunning ? <LoaderCircle size={18} className="spin" /> : <ArrowUp size={18} />}{dashboard && <span>{starting || jobRunning ? '正在处理' : '发送'}</span>}</button>
      </div>
    </form>
  </div>

  return <div className={`shell ${compact ? 'sidebar-compact' : ''} ${focused ? 'canvas-focused' : ''}`}>
    {sidebar && <button className="backdrop" aria-label="关闭项目列表" onClick={() => setSidebar(false)} />}
    <aside className={`sidebar ${sidebar ? 'open' : ''}`}>
      <button className="icon-button collapse-sidebar" title="收起侧栏" onClick={() => setCompact(true)}><PanelLeftClose size={16} /></button>
      <div className="brand"><div className="brand-mark"><Braces size={23} strokeWidth={2.3} /></div><div>Forma<span>AI 创作工作台</span></div></div>
      <button className="new-button" onClick={newDraft} disabled={!workspace || Boolean(busy)}><Plus size={18} />新建项目</button>
      <nav className="side-nav" aria-label="工作区">
        <button type="button" className={section === 'home' ? 'selected' : ''} disabled={Boolean(busy)} onClick={newDraft}><Home size={17} />首页</button>
        <button type="button" className={section === 'projects' ? 'selected' : ''} disabled={Boolean(busy)} onClick={showProjects}><LayoutDashboard size={17} />项目</button>
      </nav>
      {projects.length > 0 && <>
        <div className="section-label">最近项目</div>
        <nav className="projects" aria-label="最近项目">
          {projects.slice(0, 8).map(project =>
            <button key={project.id} disabled={Boolean(busy)} className={project.id === detail?.project.id ? 'selected' : ''}
              onClick={() => openProject(project.id)} title={project.name}><Folder size={16} /><span>{project.name}</span></button>)}
        </nav>
      </>}
      <div className="side-footer"><span className="avatar">访</span><div>访客工作区<small>项目随当前浏览器恢复</small></div></div>
    </aside>

    {dashboard ? <main className="main dashboard">
      <header className="topbar">
        <div className="dashboard-title">
          {compact && <button className="icon-button expand-sidebar" title="展开侧栏" onClick={() => setCompact(false)}><PanelLeftOpen size={18} /></button>}
          <button className="icon-button mobile-only" title="项目列表" onClick={() => setSidebar(true)}><Menu size={20} /></button>
          <span>{section === 'projects' ? '项目' : '首页'}</span>
        </div>
        {themeControl}
      </header>
      <div className="dashboard-stage">
        {section === 'projects' ? <section className="project-library">
          <div className="library-heading"><h1>我的项目</h1><span>{projects.length} 个项目</span></div>
          <div className="library-tools"><label className="project-search"><Search size={17} /><input aria-label="搜索项目" value={query} onChange={event => setQuery(event.target.value)} /></label>
            <div className="tabs">{[['all', '全部'], ['app', '应用与图片'], ['content', '内容']].map(([value, label]) => <button key={value} aria-pressed={projectFilter === value} className={projectFilter === value ? 'selected' : ''} onClick={() => setProjectFilter(value)}>{label}</button>)}</div></div>
          {error && <div role="alert" className="notice error">{error}</div>}
          {projects.length ? <ProjectTiles projects={filteredProjects} openProject={openProject} busy={busy} jobs={jobs} />
            : <div className="library-empty"><Folder size={27} /><p>还没有项目</p><button type="button" className="new-button" onClick={newDraft}>新建项目</button></div>}
          {projects.length > 0 && !filteredProjects.length && <p className="no-results">没有匹配的项目</p>}
        </section> : <section className="creation">
          <div className="creation-heading">
            <span className="creation-eyebrow"><Sparkles size={15} /> FORMA WORKSPACE</span><h1>你想做点什么？</h1>
          </div>
          {composer}
          {!jobPending && !jobRunning && <section className="starter-section" aria-label="示例需求">
            <h2>从简单的例子开始</h2>
            <div className="starter-grid">{STARTER_PROMPTS.map(example => <button key={example.title} type="button" className="starter-card"
              disabled={Boolean(busy) || starting || !workspace} onClick={() => { setPrompt(example.prompt); input.current?.focus() }}>
              <span className="starter-icon" aria-hidden="true">{example.icon}</span><strong>{example.title}</strong><small>{example.description}</small>
            </button>)}</div>
          </section>}
          <SubmittedPrompt pending={jobPending} failedDraft={failedDraft} />
          <ProcessTimeline steps={jobSteps} busy={jobRunning} failed={currentJob?.status === 'failed'} />
          {projects.length > 0 && <section className="home-projects">
            <div className="home-projects-heading"><h2>最近项目</h2><button onClick={showProjects}>查看全部</button></div>
            <ProjectTiles projects={projects.slice(0, 4)} openProject={openProject} busy={busy} jobs={jobs} />
          </section>}
        </section>}
      </div>
    </main> : <main className="main">
      <header className="topbar">
        <div className="project-title">
          <button className="icon-button back-home" title="返回首页" disabled={Boolean(busy)} onClick={newDraft}><ArrowLeft size={17} /></button>
          {compact && <button className="icon-button expand-sidebar" title="展开侧栏" onClick={() => setCompact(false)}><PanelLeftOpen size={18} /></button>}<button className="icon-button mobile-only" title="项目列表" onClick={() => setSidebar(true)}><Menu size={20} /></button>
          {isContent ? <FileText size={19} className="project-icon" /> : <AppWindow size={19} className="project-icon" />}<h1>{detail?.project.name ?? '项目'}</h1><span className={`save-state ${jobRunning ? 'working' : ''}`}>{jobRunning ? '处理中' : detail?.active ? '已保存' : '草稿'}</span></div>
        <div className="header-actions">
            {themeControl}
            <button className={`outline-button ${showHistory ? 'selected' : ''}`} disabled={!detail?.versions.length}
            aria-expanded={showHistory} onClick={() => setShowHistory(value => !value)}><History size={16} /><span>版本历史</span></button>
        </div>
      </header>
      <div className="mobile-workspace-tabs" aria-label="工作台视图">
        <button className={mobilePane === 'conversation' ? 'selected' : ''} aria-pressed={mobilePane === 'conversation'} onClick={() => setMobilePane('conversation')}><Sparkles size={15} />对话{jobRunning && <LoaderCircle size={13} className="spin" />}</button>
        <button className={mobilePane === 'preview' ? 'selected' : ''} aria-pressed={mobilePane === 'preview'} onClick={() => setMobilePane('preview')}><Monitor size={15} />预览</button>
      </div>
      <div className={`workspace mobile-${mobilePane}`}>
        <section className="conversation">
          <div className="section-header"><Sparkles size={17} /><h2>项目对话</h2></div>
          <div className="messages" ref={messages} aria-live="polite">
            {detail?.messages.map(message => <div key={message.id} className={`message ${message.role}`}>
              <div className="message-caption">{message.role === 'user' ? '你' : message.role === 'system' ? '版本历史' : 'Forma'}</div>
              <div className="bubble">{message.content}</div>
              {message.role !== 'user' && detail.versions.find(version => version.id === message.version_id) && <button className={`version-card ${active?.id === message.version_id ? 'selected' : ''}`} disabled={Boolean(busy)} onClick={() => inspectVersion(message.version_id)}>
                <span><AppWindow size={17} /><strong>版本 {detail.versions.find(version => version.id === message.version_id).number}</strong></span>
                <small>{active?.id === message.version_id ? '正在查看' : '查看此版本'}<Eye size={14} /></small>
              </button>}
            </div>)}
            <SubmittedPrompt pending={jobPending} failedDraft={failedDraft} />
            <ProcessTimeline steps={jobSteps} busy={jobRunning} failed={currentJob?.status === 'failed'} />
          </div>
          {viewing && <div className="editing-context">正在查看 v{viewing.number}，继续修改将基于当前版本 v{detail.active.number}。<button onClick={() => setViewing(null)}>返回当前版本</button></div>}
          {composer}
        </section>
        <section className="canvas" aria-label={isContent ? '内容画布' : '应用画布'}>
          <div className="canvas-toolbar">
            <div className="tabs" aria-label="画布视图">{(isImage ? [['preview', '图片', FileText]] : isContent ? [['preview', '内容', FileText], ['code', 'Markdown', Code2]] : [['preview', '应用预览', Monitor], ['code', '代码', Code2]]).map(([value, label, Icon]) =>
              <button key={value} aria-pressed={pane === value} className={pane === value ? 'selected' : ''} onClick={() => setPane(value)}><Icon size={16} />{label}</button>)}</div>
            <div className="canvas-actions">
              {active && pane === 'preview' && !isContent && !isImage && <>
                <button className="icon-button" title={device === 'desktop' ? '切换手机尺寸' : '切换桌面尺寸'} onClick={() => setDevice(value => value === 'desktop' ? 'mobile' : 'desktop')}>
                  {device === 'desktop' ? <Smartphone size={17} /> : <Monitor size={17} />}</button>
                <button className="icon-button" title="重载预览" onClick={() => setPreviewRevision(value => value + 1)}><RotateCcw size={16} /></button>
              </>}
              {active && <>
                {!isImage && <button className="icon-button" title={isContent ? '复制 Markdown' : '复制 HTML'} onClick={copy}><Copy size={16} /></button>}
                <button className="icon-button" title={isImage ? '下载图片' : isContent ? '下载 Markdown' : '下载 HTML'} onClick={download}><Download size={17} /></button>
              </>}
              <button className="icon-button" title={focused ? '退出专注预览' : '专注预览'} aria-pressed={focused} onClick={() => setFocused(value => !value)}>{focused ? <Minimize2 size={16} /> : <Maximize2 size={16} />}</button>
              <span className="version">{versionLabel}</span>
            </div>
          </div>
          {viewing && <div className="version-banner"><span>正在查看历史版本 <strong>v{viewing.number}</strong></span><div><button className="outline-button" onClick={() => setViewing(null)}>返回当前版本</button><button className="outline-button" disabled={Boolean(busy)} onClick={() => rollback(viewing.id)}><RotateCcw size={14} />恢复此版本</button></div></div>}
          <div className="canvas-body">
            {(active
              ? pane === 'preview'
                ? isImage
                  ? <div className="image-result"><img src={imageData} alt="生成图片" /></div>
                  : isContent
                  ? <div className="document-scroll"><article className="document"><Markdown remarkPlugins={[remarkGfm, remarkTextArrows]} urlTransform={safeContentUrl}
                    skipHtml disallowedElements={['img']}>{active.markdown}</Markdown></article></div>
                  : <Preview key={`${detail.project.id}:${active.id}:${previewRevision}`} projectId={detail.project.id} versionId={active.id}
                    device={device} onRepair={fillRepair} repairDisabled={Boolean(busy) || jobRunning || atConcurrencyLimit || !routes.length} />
                : <div className="source"><div className="source-file">{isContent ? 'content.md' : 'index.html'} <span role="status">{copyStatus}</span></div><pre><code>{isContent ? active.markdown : active.html}</code></pre></div>
              : <div className="build-stage">
                  <div className={`build-symbol ${jobRunning ? 'building' : ''}`}><Braces size={32} /></div>
                  <h2>{jobRunning ? '正在处理你的请求' : visibleError ? '这次生成未完成' : detail?.messages.length ? '继续对话或开始创作' : '画布准备就绪'}</h2>
                  <p>{jobRunning ? jobSteps.at(-1)?.message : visibleError ? '你的需求保留在对话中，可以重新编辑后再试。' : detail?.messages.length ? '对话已保存。你可以继续交流，也可以描述希望直接生成的成果。' : '生成完成后，结果将在这里展示。'}</p>
                  {jobRunning && <span className="build-pulse"><i /><i /><i /></span>}
                </div>)}
            {showHistory && detail?.versions.length > 0 && <aside className="history">
              <div className="history-heading"><h2>版本历史</h2><button className="icon-button" title="关闭版本历史" onClick={() => setShowHistory(false)}><X size={18} /></button></div>
              <ul>{detail.versions.map(version => <li key={version.id}>
                <div className="version-row"><strong>v{version.number}</strong>{version.id === detail.project.head && <span>当前版本</span>}</div>
                <p>{version.summary}</p><small>{new Date(version.created_at).toLocaleString('zh-CN')}</small>
                <button disabled={Boolean(busy)} className="outline-button" onClick={() => inspectVersion(version.id)}><Eye size={14} />查看版本</button>
                {version.id !== detail.project.head && <button disabled={Boolean(busy)} className="outline-button" onClick={() => rollback(version.id)}><RotateCcw size={14} />恢复此版本</button>}
              </li>)}</ul>
            </aside>}
          </div>
          <footer className="canvas-footer">
            <span><i />{jobRunning ? (detail?.active ? '正在修改 · 保留当前版本预览' : '正在生成') : isImage ? '生成图片' : isContent ? 'Markdown 内容' : '隔离沙箱预览'}</span>
            {copyStatus ? <span role="status">{copyStatus}</span> : active && <span title="这是生成当前版本的执行模型；需求初筛模型请查看工作过程">执行模型 · {active.model === 'text-edit' ? '文字修改' : active.model}</span>}
          </footer>
        </section>
      </div>
    </main>}
  </div>
}

createRoot(document.getElementById('root')).render(
  location.pathname === '/admin' || location.pathname === '/admin/' ? <AdminDashboard /> : <App />,
)

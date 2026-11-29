export const CONNECTION_UNCONFIRMED = '生成连接中断，结果暂未确认是否保存。请先从项目列表检查当前版本，再决定是否重试。'

class ServerProgressError extends Error {}

export function appendProgress(steps, step) {
  const current = Array.isArray(steps) ? steps : []
  const previous = current.at(-1)
  if (previous?.phase === step?.phase && previous?.message === step?.message) return current
  return [...current, step]
}

export async function readProgress(response, onProgress) {
  const runId = response.headers.get('X-Forma-Run-Id')
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  let result
  let lastMessage = ''
  try {
    while (true) {
      const { value = '', done } = await reader.read()
      buffer += value
      const lines = buffer.split('\n')
      buffer = done ? '' : lines.pop()
      for (const line of lines) {
        if (!line.trim()) continue
        const event = JSON.parse(line)
        if (event.type === 'progress') { lastMessage = event.message; onProgress(event) }
        if (event.type === 'result') result = event.data
        if (event.type === 'error') throw new ServerProgressError(event.message)
      }
      if (done) break
    }
    if (!result) throw new Error(CONNECTION_UNCONFIRMED)
    return result
  } catch (error) {
    if (error instanceof ServerProgressError) throw error
    if (error instanceof TypeError || error instanceof SyntaxError || error?.name === 'AbortError'
        || error.message === CONNECTION_UNCONFIRMED) {
      const failure = new Error(CONNECTION_UNCONFIRMED)
      failure.runId = runId
      failure.lastMessage = lastMessage
      failure.connectionInterrupted = true
      throw failure
    }
    throw error
  } finally {
    await reader.cancel().catch(() => {})
  }
}

export async function request(path, body, onProgress, fetcher = globalThis.fetch) {
  let response
  try {
    response = await fetcher(`/api${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'X-Forma-Request': '1', ...(onProgress && { Accept: 'application/x-ndjson' }), ...(body !== undefined && { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new Error(onProgress ? CONNECTION_UNCONFIRMED : '无法连接工作台，请检查网络后重试。')
  }
  if (onProgress && response.ok && response.headers.get('content-type')?.includes('application/x-ndjson')) {
    return readProgress(response, onProgress)
  }
  const data = await response.json().catch(() => null)
  if (!response.ok || !data) throw new Error(data?.message || '工作台连接失败，请稍后刷新重试。')
  return data
}

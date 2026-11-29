const PREFIX = 'forma:pending-generation:'

function storageOrNull(storage) {
  if (storage) return storage
  try { return globalThis.sessionStorage } catch { return null }
}

export function rememberPendingDraft(projectId, prompt, head, storage) {
  const target = storageOrNull(storage)
  if (!target || !projectId || typeof prompt !== 'string' || !prompt.trim()) return false
  try {
    target.setItem(`${PREFIX}${projectId}`, JSON.stringify({ prompt, head: head ?? null }))
    return true
  } catch {
    return false
  }
}

export function restorePendingDraft(projectId, currentHead, storage) {
  const target = storageOrNull(storage)
  if (!target || !projectId) return null
  const key = `${PREFIX}${projectId}`
  try {
    const raw = target.getItem(key)
    if (!raw) return null
    const draft = JSON.parse(raw)
    if (!draft || typeof draft.prompt !== 'string' || !draft.prompt.trim()) {
      target.removeItem(key)
      return null
    }
    if ((draft.head ?? null) !== (currentHead ?? null)) {
      target.removeItem(key)
      return null
    }
    return draft.prompt
  } catch {
    try { target.removeItem(key) } catch { /* Ignore unavailable session storage. */ }
    return null
  }
}

export function clearPendingDraft(projectId, storage) {
  const target = storageOrNull(storage)
  if (!target || !projectId) return
  try { target.removeItem(`${PREFIX}${projectId}`) } catch { /* Ignore unavailable session storage. */ }
}

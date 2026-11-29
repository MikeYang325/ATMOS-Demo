import assert from 'node:assert/strict'
import test from 'node:test'
import { clearPendingDraft, rememberPendingDraft, restorePendingDraft } from '../src/pending.js'

function createStorage() {
  const entries = new Map()
  return {
    getItem(key) { return entries.get(key) ?? null },
    setItem(key, value) { entries.set(key, String(value)) },
    removeItem(key) { entries.delete(key) },
    entries,
  }
}

test('失败需求在同一项目和版本 head 下刷新后可恢复', () => {
  const storage = createStorage()
  assert.equal(rememberPendingDraft('project-a', '继续加一个提醒功能', 'version-2', storage), true)
  assert.equal(restorePendingDraft('project-a', 'version-2', storage), '继续加一个提醒功能')
})

test('项目 head 已变化时清除待确认草稿，避免重复提交已保存需求', () => {
  const storage = createStorage()
  rememberPendingDraft('project-a', '创建计数器', 'version-2', storage)
  assert.equal(restorePendingDraft('project-a', 'version-3', storage), null)
  assert.equal(storage.entries.size, 0)
})

test('损坏的草稿记录会被清除，不影响项目加载', () => {
  const storage = createStorage()
  storage.setItem('forma:pending-generation:project-a', '{broken json')
  assert.equal(restorePendingDraft('project-a', null, storage), null)
  assert.equal(storage.entries.size, 0)
})

test('保存成功后可删除对应项目的待确认草稿', () => {
  const storage = createStorage()
  rememberPendingDraft('project-a', '任务 A', null, storage)
  rememberPendingDraft('project-b', '任务 B', null, storage)
  clearPendingDraft('project-a', storage)
  assert.equal(restorePendingDraft('project-a', null, storage), null)
  assert.equal(restorePendingDraft('project-b', null, storage), '任务 B')
})

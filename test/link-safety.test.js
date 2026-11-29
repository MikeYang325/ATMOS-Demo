import assert from 'node:assert/strict'
import test from 'node:test'
import { safeContentUrl } from '../src/linkSafety.js'

test('内容预览不把本机、内网和实例元数据地址变成可点击链接', () => {
  for (const url of ['http://169.254.169.254/latest/meta-data/', 'http://localhost:8080/admin',
    'http://127.0.0.1/', 'http://10.0.0.1/', 'http://192.168.1.1/', 'http://172.16.0.1/',
    'http://[::1]/', 'javascript:alert(1)']) assert.equal(safeContentUrl(url), '')
  assert.equal(safeContentUrl('https://example.com/guide'), 'https://example.com/guide')
})

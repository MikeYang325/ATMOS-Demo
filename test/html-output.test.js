import assert from 'node:assert/strict'
import test from 'node:test'
import {validateHtml,repairMessages,previewMarkup} from '../server/code.js'
const html='<!doctype html><html><head><title>游戏</title></head><body><canvas></canvas></body></html>'
test('完整 HTML 外的说明不应触发整页重新生成',()=>{
  assert.equal(validateHtml({content:'这是完整游戏：\n'+html+'\n使用方向键移动。'}).html,html)
  assert.ok(validateHtml({content:html,truncated:true}).issue)
  assert.ok(validateHtml({content:html+html}).issue)
})
test('内嵌 JavaScript 语法错误会拦截，合法模块与 JSON 数据脚本可通过',()=>{
  const classic='<!doctype html><html><head></head><body><script>const timer = () => 1;</script><script type="application/json">{"x":1}</script></body></html>'
  const module='<!doctype html><html><head></head><body><script type="module">const value = await Promise.resolve(1);</script></body></html>'
  const malformed='<!doctype html><html><head></head><body><script>const timer = () => ;</script></body></html>'
  assert.equal(validateHtml({content:classic}).html,classic)
  assert.equal(validateHtml({content:module}).html,module)
  assert.match(validateHtml({content:malformed}).issue,/第 1 段内嵌 JavaScript 在第 1 行存在语法错误/)
})
test('输入、选择框和按钮必须有可访问名称，placeholder 不算标签',()=>{
  const page=body=>`<!doctype html><html><head></head><body>${body}</body></html>`
  const placeholderOnly=page('<input id="task" placeholder="输入新任务"><button>添加</button>')
  assert.match(validateHtml({content:placeholderOnly}).issue,/缺少可访问名称.*placeholder 不能代替标签/)
  const labelled=page('<label for="task">新任务</label><input id="task" placeholder="输入新任务"><button>添加</button>')
  assert.equal(validateHtml({content:labelled}).html,labelled)
  const ariaLabelled=page('<span id="sort-name">排序方式</span><select aria-labelledby="sort-name"><option>最近</option></select><button aria-label="删除任务"><svg></svg></button>')
  assert.equal(validateHtml({content:ariaLabelled}).html,ariaLabelled)
  const unnamedButton=page('<label for="task">新任务</label><input id="task"><button><svg></svg></button>')
  assert.match(validateHtml({content:unnamedButton}).issue,/button 控件缺少可访问名称/)
})
test('预览运行错误报告包含有界的消息与代码位置',()=>{
  const markup=previewMarkup(html,{},'12345678-1234-1234-1234-123456789abc')
  assert.match(markup,/safeDetail/)
  assert.match(markup,/event\.lineno/)
  assert.match(markup,/event\.colno/)
  assert.match(markup,/report\('runtime', true, safeDetail/)
})
test('注入页面的外部请求受沙箱 CSP 限制且危险嵌入元素被移除',()=>{
  const page='<!doctype html><html><head><title>安全测试</title></head><body><img src="https://example.invalid/pixel"><iframe src="https://example.invalid/"></iframe><button>测试</button></body></html>'
  const markup=previewMarkup(page,{},'12345678-1234-1234-1234-123456789abc')
  assert.match(markup,/connect-src 'none'/)
  assert.match(markup,/img-src data: blob:/)
  assert.match(markup,/frame-src 'none'/)
  assert.doesNotMatch(markup,/<iframe\b/i)
})
test('上游截断输出时请求从原需求重写完整文档',()=>{
  const messages=[{role:'user',content:'创建可闯关游戏'}]
  const repair=repairMessages(messages,{content:'partial-broken-code',truncated:true},'输出截断')
  assert.equal(repair[0],messages[0])
  assert.ok(!JSON.stringify(repair).includes('partial-broken-code'))
})

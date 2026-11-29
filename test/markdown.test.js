import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import test from 'node:test'
import { remarkTextArrows } from '../src/markdown.js'

test('existing Markdown table arrows display as Unicode while code and other expressions remain literal', () => {
  const source = [
    '| 天数 | 路线 |', '| --- | --- |', '| D3 | 旧金山 $\\rightarrow$ 蒙特雷 |',
    '', '原文：`$\\rightarrow$`，公式：$x \\rightarrow y$。',
  ].join('\n')
  const output = renderToStaticMarkup(createElement(Markdown, {
    remarkPlugins: [remarkGfm, remarkTextArrows],
  }, source))
  assert.match(output, /<td>旧金山 → 蒙特雷<\/td>/)
  assert.match(output, /<code>\$\\rightarrow\$<\/code>/)
  assert.match(output, /\$x \\rightarrow y\$/)
})

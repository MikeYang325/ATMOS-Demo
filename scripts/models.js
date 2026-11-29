import { completion, listModels, modelConfig } from '../server/models.js'

const args = process.argv.slice(2)
const index = args.indexOf('--probe')
const explicit = index >= 0 ? args[index + 1] : undefined
const config = modelConfig()
const channel = config.providers.get('primary')
if (!channel.key) {
  console.error('请先在后端 .env 配置 MODEL_API_KEY。')
  process.exit(1)
}

let ids
try {
  ids = await listModels(channel, config.timeout)
  console.log(`GET /models：${ids.length} 个去重模型 ID`)
  for (const id of ids) console.log(JSON.stringify(id))
} catch (error) {
  console.error(`GET /models：${error.code} · ${error.message}`)
  process.exitCode = 1
}

if (index >= 0) {
  const eligible = (ids || []).filter(id => !/embed|rerank|audio|whisper|image|video|moderation|tts|transcri|realtime|search|ocr|reason|thinking|preview|(^|[-/:])o[134]($|[-/:])/i.test(id))
  const candidate = explicit || (config.routes.balanced.find(entry => entry.provider === 'primary')?.model)
    || eligible.find(id => /mini|flash|haiku|lite|small|turbo/i.test(id))
    || eligible.find(id => /chat|instruct/i.test(id))
  if (!candidate) {
    console.error('没有可自动探测的聊天候选。可使用 --probe <服务商明确提供的模型 ID>。')
    process.exitCode = 1
  } else {
    try {
      const result = await completion(channel, candidate, [
        { role: 'user', content: 'Reply with the single word OK.' },
      ], config.timeout, 16)
      if (typeof result.content !== 'string' || !result.content.trim()) {
        console.error(`聊天验证 ${JSON.stringify(candidate)}：请求返回，但没有可读文本。`)
        process.exitCode = 1
      } else {
        console.log(`聊天验证 ${JSON.stringify(candidate)}：成功，返回可读文本（请求上限 16 tokens）。`)
      }
    } catch (error) {
      console.error(`聊天验证 ${JSON.stringify(candidate)}：${error.code} · ${error.message}`)
      process.exitCode = 1
    }
  }
}

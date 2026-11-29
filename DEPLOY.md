# 部署 Forma

Forma 的 React 前端和 API 由同一个 Cloudflare Worker 提供，D1 保存项目、对话与版本。模型调用仅在服务端执行。

## 准备

1. 安装 Node.js 22.18+，运行 `npm ci`。
2. 在自己的 Cloudflare 账号创建 D1 数据库，更新 `wrangler.jsonc` 中的数据库 ID、Worker 名称和自定义域名。
3. 配置已验证的模型服务端参数。密钥只用 Worker Secret 或本地未跟踪的 `.dev.vars`，不要写入仓库、`VITE_*` 变量或构建产物。
4. 按照自己的模型权限设置入口、初筛和任务候选。模型目录可见不代表实际可调用，先进行低额度真实请求验证。

## 本地运行

```bash
npm ci
npx wrangler d1 migrations apply DB --local
npm run dev:worker
```

本地密钥放在 `.dev.vars`。Node.js 加 SQLite 的本地运行方式可使用 `.env` 和 `npm run dev`。

## 发布

```bash
npx wrangler d1 migrations apply DB --remote
npm run deploy:worker
```

部署后从外部网络打开 HTTPS 地址，完成一次生成、预览、修改、刷新恢复和版本回滚。管理后台需要单独配置 `FORMA_ADMIN_PASSWORD` Worker Secret。

公开演示前应配置并验证访客调用频率、全站并发及调用预算。当前生产配置的这些应用层限制为 0，表示关闭；上游服务商仍可能独立计费或限流。单次输入、模型输出、请求超时和重试仍有边界。

生成应用在隔离 iframe 中运行，工作台数据保存在 D1，生成应用自身的数据保存在当前浏览器。部署更新时保留 D1 数据库并核对迁移结果。

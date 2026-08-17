---
name: shuiyuan-bot-deploy
description: 部署、升级、验证与回滚水源自动回帖机器人（Cloudflare Worker）。当用户要自托管机器人、配置 wrangler/D1/secrets/双读凭据/LLM/生图/搜索、执行 dry-run、检查 health 与可观测性、升级或回滚时使用；默认限制在 Cloudflare 免费额度内。
---

# 部署水源自动回帖机器人

按以下顺序部署。不要把凭据、私有人设、资源 ID 或生产日志写进仓库和对话；不要擅自改动现有限额数值。

## 硬性门禁

1. 只把密钥写入 Cloudflare secrets；本地调试使用已被忽略且权限为 mode 600 的 `.dev.vars`。
2. 发布包部署前运行 `npm run typecheck` 和 `npm run deploy -- --dry-run`。自动化测试在开发源仓完成，不随发布包分发。
3. 首次上线先启用 `BOT_DRY_RUN_DEFAULT=true`，观察至少 10 个 Cron 窗口无 Discourse、AI、D1 或 Durable Object I/O，再转正。
4. 免费额度、预算含义和告警线以仓库根目录的 [`CLOUDFLARE_FREE_TIER.md`](../../CLOUDFLARE_FREE_TIER.md) 为准。

## 前置条件

- Cloudflare 账号、Node.js 20 或更新版本，以及完成授权的 `npx wrangler login`。
- 获准使用的 Discourse 账号和 User API Key，至少具备目标话题的读取与回帖权限。
- Anthropic 协议或 OpenAI 兼容的 LLM 端点、模型名与 API key。
- 可选的生图后端：Workers AI 绑定，或 OpenAI 兼容图片端点。

## 准备发布包

```bash
git clone <repo>
cd shuiyuan-auto-reply-bot
cp wrangler.toml.example wrangler.toml
npm install
npm run typecheck
npm run deploy -- --dry-run
```

`wrangler.toml` 是 operator-private 文件且应保持 gitignored。dry-run 必须显示一个 Cron、一个 D1 binding、一个 SQLite Durable Object binding、无 KV，压缩包小于项目的 250 KiB 回归阈值。

## 配置 `wrangler.toml`

填写全部 `<PLACEHOLDER>`，但保留模板中不需要调整的数值：

- `BOT_AUTO_REPLY_TOPIC_ID`：获准监听的话题 ID，多个值以逗号分隔；`BOT_RECENT_ONLY_TOPIC_IDS` 只扫描相应话题的最新窗口。
- `BOT_TRIGGER_WORD`：触发前缀。`BOT_IMAGE_COMMAND`、`BOT_SEARCH_COMMAND` 分别控制严格的画图和搜索命令，二者不得相同。
- `BOT_MAX_CANDIDATE_ATTEMPTS`：同一源帖修订版最多执行的真实处理尝试数；达到上限后发送确定性失败提示，避免坏候选无限重试。
- `AI_PROVIDER_KIND`、`AI_PROVIDER_URL`、`AI_PROVIDER_MODEL`、鉴权头和超时：按供应商协议填写。
- `[[d1_databases]]` 的 `database_id`：由创建 D1 数据库时返回。
- `[ai]` 与 `BOT_IMAGE_PROVIDER`：使用 Workers AI 时保留；使用外部图片端点时选择 `openai` 并配置对应 URL、模型和 secret；不需要生图时选择 `off`。
- `BOT_TOOL_IMAGE_ENABLED`、`BOT_TOOL_SEARCH_ENABLED` 与 `BOT_TOOL_SEARCH_ROUNDS`：控制普通对话中的工具调用；每次尝试仍受 Durable Object 原子预算约束。

人设有两种互斥配置方式：把静态内容写进 `BOT_SYSTEM_PROMPT`，或在 TOML 中留空并执行：

```bash
npx wrangler secret put BOT_SYSTEM_PROMPT < myprompt.md
```

不要同时设置 var 和同名 secret。人设与系统规则是跨请求缓存前缀，部署后保持逐字节稳定；当前帖子、历史对话、搜索材料和每轮指令放在后续消息中，因此搜索仍携带同一系统提示词与同一用户的对话上下文，而不会为不同调用形态制造 system prompt 变体。

搜索命令和明确的自然语言搜索意图会直接进入搜索流水线。普通聊天也可输出严格的单对象工具 JSON。搜索输入会先归一化成适合 Discourse 的关键词；短用户名查询会补充 `@name`、`user:name` 等操作符。工具 JSON 只用于内部执行，不能作为正文发布；最终回复可以保留论坛支持的 Markdown、引用、链接、图片、HTML、BBCode 和代码块。

## 配置 secrets

```bash
npx wrangler secret put DISCOURSE_USER_API_KEY
npx wrangler secret put AI_PROVIDER_API_KEY
npx wrangler secret put DISCOURSE_USER_API_CLIENT_ID
# 可选的只读轮换凭据，key 与 client id 按实际需要配置：
npx wrangler secret put DISCOURSE_USER_API_KEY_SECONDARY
npx wrangler secret put DISCOURSE_USER_API_CLIENT_ID_SECONDARY
# 外部生图后端才需要：
npx wrangler secret put BOT_IMAGE_API_KEY
npx wrangler secret list
```

主凭据负责所有写操作。副凭据只参与 GET 请求的 401/403/429 单次故障转移，绝不用于重放回帖。`secret list` 只能检查名称，不要打印或读取值。

## 创建并迁移 D1

```bash
npx wrangler d1 create BOT_MEMORY
# 将返回的 database_id 写入私有 wrangler.toml
npm run db:migrate:remote
```

升级时如有新迁移，先应用迁移再部署 Worker。

## dry-run、转正与验证

1. 将私有配置设为 `BOT_DRY_RUN_DEFAULT=true` 后运行 `npm run deploy`。
2. 请求 `GET https://<worker-host>/health`。HTTP 200 且 `ready:true` 表示必需项齐全；503 只列出缺失的 binding、配置或 secret 名称。`image_provider` 仅根据配置报告 `workersai`、`openai`、`off` 或 `invalid`，不会调用外部服务。
3. 使用 `npx wrangler tail --format json` 观察至少 10 个 Cron 窗口。dry-run 不应产生论坛、AI、D1 或 Durable Object I/O。
4. 转正后重新部署，在授权话题分别验证普通回复、`画：`、`搜：` 与会话内工具；等待至少两个 Cron 窗口确认没有重复回复。

Cloudflare Observability 已在模板中启用。`ai_usage` 记录供应商返回的 input/output/cache_read/cache_write；`ai_generated` 会记录每次成功调用的完整模型输出，并发生在工具解析和发送前。把日志访问权限视为论坛内容访问权限，排查时不要把事件原文复制进公共 issue 或仓库。

## 升级与回滚

- 升级：拉取代码，核对私有配置未被覆盖，运行 typecheck 和 Wrangler dry-run，有迁移则先迁移，再部署并复查 `/health` 与日志。
- 回滚：运行 `npx wrangler rollback`，然后确认 `/health`、部署列表和下一轮 `poll_result`。D1 schema 回滚需单独评估，不能假定 Worker 回滚会撤销数据库迁移。

## 排障速查

| 现象 | 首查 |
|---|---|
| `/health` 503 | 响应列出的缺失名称；副 client id 存在但副 key 缺失也会失败 |
| Discourse 401/403 | User API Key scope、client id、目标话题权限与凭据是否过期 |
| `discourse_key_failover` | 主/副只读凭据的 slot、状态码与 `Retry-After`；不要记录 key 值 |
| `ai_provider_error` 或 429 | provider URL、协议、模型、鉴权头、账户额度与持久化退避 |
| 回复缺席 | `poll_result`、`candidate_retry`、候选尝试上限、话题 ID、触发词和 dry-run 状态 |
| 搜索未发生 | 是否命中明确搜索意图、搜索预算、`tool_search_*` 与 `search_degraded`/`search_failed` |
| token 或缓存异常 | 只依据 `ai_usage.cache_read/cache_write`；确认 system prompt 稳定、历史轮仍在缓存窗口内 |
| 回复被降级 | 工具 JSON、空输出、控制字符、触发词回显或搜索结束后仍承诺继续搜索 |

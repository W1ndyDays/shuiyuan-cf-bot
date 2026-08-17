---
name: shuiyuan-auto-reply-bot
description: 水源自动回帖机器人（Cloudflare Worker）发布包的开发与运维引导。在本仓库做代码、配置或部署相关改动前，先按此 skill 建立上下文：架构地图、改动落点、typecheck/dry-run 门禁、预算与安全不变式、运维命令与观察字典。
---

# shuiyuan-auto-reply-bot 开发引导

一个部署在 Cloudflare Workers 免费层的水源社区（Discourse）机器人：每分钟 Cron 轮询授权话题，回复以 `【bot】` 开头的帖子。支持闲聊（人设 LLM）、`【bot】画：<描述>` 生图（Workers AI FLUX）、`【bot】搜：<问题>` 论坛深搜，以及模型自主决定的会话内画图/搜索工具调用。

**最高约束：一切设计必须装进 Cloudflare 免费额度（CPU ~10ms/次、每日 1 万 Neurons、cron 墙钟 15 分钟），且永不向论坛发出不安全内容。**

## 架构地图

| 文件 | 职责 |
|---|---|
| `src/index.ts` | 入口：scheduled → runPoll；`GET /health`（唯一 HTTP 面） |
| `src/core.ts` | Env/BotConfig/loadConfig、触发与自帖判定、出站文本拼装（含图片 markup 与搜索链接的**安全拼装**）、HttpError/logEvent |
| `src/poll.ts` | 轮询主循环与候选处理：cursor 推进、扫描预算、租约、草稿重发、**会话内工具分支**、单轮上限 |
| `src/coordinator.ts` | Durable Object 单例：幂等、租约、退避、cursor、**全部预算计数器**（回帖/AI/图片/搜索）、execute 前源帖复核与出站校验 |
| `src/ai.ts` | LLM 调用（anthropic/openai 双协议、`cache_control` 缓存断点、超时中止）、system/user prompt 构造（缓存友好的前缀顺序） |
| `src/image.ts` | 图片命令解析、Workers AI / OpenAI 兼容生图、MIME 嗅探 |
| `src/search.ts` | 搜索命令解析、深搜流水线（规划→搜索→精读→综合）、`extractJson` 容错提取、降级链 |
| `src/tools.ts` | 会话内工具请求解析（严格单对象 schema）与确定性降级文案 |
| `src/discourse.ts` | Discourse API 客户端：读帖/分页/搜索/上传/发帖、双 Key 读轮换 |
| `src/memory.ts` | D1：冻结前缀对话上下文、pending_replies 草稿（含 image/search 附件列） |
| `panel/` | **本地**控制面板（不上传 CF，wrangler 只打包 src 入口图） |
| `skills/deploy-bot/` | **面向自部署用户**的部署 skill（前置条件→配置→secrets→D1→dry-run 门禁→验证→回滚→排障） |
| `prompts/`、`CLOUDFLARE_FREE_TIER.md`、`CLOUDFLARE_TIERS.md` | 预制人设；免费层预算/告警线；收费层级参考（免费 vs Workers Paid $5/月） |

## 硬性门禁（每次改动必过）

```bash
npm run typecheck     # 零诊断
npm run deploy -- --dry-run   # bundle < 250 KiB（免费层天花板 3 MiB）
```

- 发布包不携带开发源仓的自动化测试；代码同步进来前应在开发源仓完成测试。
- 生产部署前按 README Rollout 走，并逐项核对私有 `wrangler.toml`。
- 改 D1 schema 需新迁移 `migrations/000N_*.sql`，先 `db:migrate:local` 验证再 remote。

## 安全不变式（任何改动不得破坏）

1. **工具 JSON 永不外泄**：模型正文可使用论坛支持的 Markdown、链接、图片、HTML 和 BBCode，但 `parseToolRequest` 识别到的工具请求绝不能作为最终正文发布；搜索结束后也不能发布无法兑现的“再搜”承诺。
2. **预算全部尝试制、原子消耗**：新预算照抄图片/搜索模式（prepare 时或 `/consume-*-budget` 决策时），429 带 Retry-After 走退避；deferred 草稿重发不消耗。
3. **密钥只存 Cloudflare secrets 或 mode-600 `.dev.vars`**；日志不含 prompt/凭据。按运维要求，每次成功 LLM 调用会通过 `ai_generated.text` 记录完整模型输出，因此日志访问权限等同于回复内容访问权限。
4. **发布面无泄露**：`wrangler.toml` 是 gitignored 的（发布用 `wrangler.toml.example`）；`myprompt.md` 也是 gitignored；文档不含社区真实人物、worker URL、D1 UUID、网关地址或可观测性事件原文。任何新增文档同理。
5. **execute 前复核源帖**（hash/作者/触发词），变则终局放弃。
6. **CPU/墙钟**：新增重活先问"是不是 I/O 等待"；解析大 JSON 要截断；每轮轮询的搜索/画图次数有上限（搜索 1、工具图 2）。

## 常见改动落点

- **新直接命令**（如 `【bot】X：…`）：仿 `parseImageCommand`/`parseSearchCommand` → poll.ts 加分支与 prepare 预算字段 → coordinator 加计数器与 execute 拼装；先在开发源仓补齐并运行测试，再同步发布包。
- **新会话内工具**：ai.ts `toolProtocol` 加条目 → tools.ts schema → poll.ts 工具分支（预算消耗 + 单轮上限 + 降级文案；搜索走多轮循环 `BOT_TOOL_SEARCH_ROUNDS`，终局必须 suppressTools 调用）。注意：system 提示词对**所有调用形态字节一致**（前缀缓存的根基），每轮差异指令一律走 `buildSteer` → 最终消息末尾的 `SYSTEM_DIRECTIVE` 行，绝不能再开 system 变体。
- **新配置项**：core.ts Env/BotConfig/loadConfig + 私有 wrangler.toml + wrangler.toml.example + README 配置表；示例配置与实际部署配置的限额不得意外漂移。
- **改提醒文案/超时**：全部走 `BOT_TEXT_*` 与 `*_TIMEOUT_MS` 环境变量（core.ts `DEFAULT_TEXTS` 是代码内默认值）；超时类错误（`image_provider_timeout`/`ai_timeout`/`discourse_timeout`）发确定性提醒而不是静默重试，判定用 core.ts 的 `isTimeoutError`。
- **改人设**：wrangler.toml `BOT_SYSTEM_PROMPT`（保持静态，跨用户缓存前缀依赖它逐字节稳定）。wrangler.toml 是 gitignored 的——如果想避免人设入库，用 secret 部署（`npx wrangler secret put BOT_SYSTEM_PROMPT < myprompt.md`，var 与 secret 共享命名空间，不要两者都设）。

## 运维命令

```bash
npm run panel                     # 本地控制面板 http://127.0.0.1:8788
npx wrangler tail --format json   # 实时日志
npx wrangler deployments list     # 部署历史
npx wrangler rollback             # 回滚上一版
npm run db:migrate:remote         # 应用 D1 迁移
```

停机开关：wrangler.toml `BOT_DRY_RUN_DEFAULT="true"` + deploy（面板有按钮）。

## 日志事件字典（观察用）

`poll_result`（每轮汇总：scanned/candidates/replied）、`ai_usage`（每次 LLM 调用的 input/output/cache_read/cache_write）、`ai_generated`（每次成功 LLM 调用的完整原始生成文本，发生在工具解析、安全校验和论坛发送之前）、`reply_succeeded`（含 image/search 标志）、`candidate_retry`、`image_failed`、`search_degraded`/`search_failed`、`tool_search_report_retried`、`tool_image_*`/`tool_search_*`、`discourse_key_failover`、`ai_failed`。任何 `unsafe_reply:*` 都值得人工看一眼。

## 发布检查单

1. 开发源仓测试已通过，发布包 `typecheck` + dry-run 两绿；2. `git diff --check`；3. 迁移已 remote 应用；4. README/DEV_PROGRESS/CLOUDFLARE_FREE_TIER 同步（限额数字变了三处都要改）；5. 部署后发测试帖验证命令路径 + 观察一轮 `poll_result`；6. 24 小时账户用量对照 `CLOUDFLARE_FREE_TIER.md` 告警线。

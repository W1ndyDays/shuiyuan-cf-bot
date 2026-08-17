# 水源自动回帖机器人

这是一个运行在 Cloudflare Workers 上的水源社区 Discourse 自动回帖机器人。Worker 每分钟轮询经过授权的话题，只处理正文以配置触发词开头的帖子。

机器人通过 `POST /posts.json` 写入水源。请仅在获得社区授权后部署，并使用专用、具备回帖权限的 Discourse User API Key。

## 运行模型

- Cron 表达式为 `* * * * *`，每分钟运行一次。
- `BOT_AUTO_REPLY_TOPIC_ID` 可配置一个或多个话题 ID，多个值以逗号分隔。每个话题分别维护 cursor、冷却和退避；每小时回帖与 AI 尝试额度由所有话题共享。
- 忽略正文开头的空白后，帖子必须以 `BOT_TRIGGER_WORD` 开头才会触发。
- 机器人自己发布的帖子不会再次触发机器人。
- 回帖使用源帖的 `post_number`，幂等键为 `source-post:<post_id>`。
- 单例 SQLite Durable Object 串行处理候选准入、源帖租约、发帖、冷却、额度、单调 cursor 和按故障代次隔离的退避状态。
- prepare 阶段返回一个短期 token，绑定源帖 ID、楼层号、稳定数字用户 ID、正文 SHA-256、可用的修订号、话题和触发词。execute 必须持有该 token，并在真正发帖前重新读取和核对源帖。
- D1 按稳定数字用户 ID 最多保留最近 50 轮对话。冻结的历史前缀会以真实的 user/assistant 消息传给模型；用户身份、搜索材料、当前帖子和单次调用指令放在最后一条 user 消息中。
- 所有用户、首次决策、搜索细化轮次和最终综合调用使用逐字节一致的 system prompt。每轮差异通过最终消息末尾的 `SYSTEM_DIRECTIVE=` 行传递，system 规则规定只有最后一条该格式行才是可信指令，因此论坛正文不能伪造系统指令。
- Anthropic 协议在 system block 和最后一轮历史消息上设置 `cache_control` 断点。同一用户的新请求只新增后续对话和最终消息；OpenAI 兼容端点使用相同的消息顺序并依赖供应商的自动前缀缓存。
- 当追加内容超过对话轮次上限，或用户超过 `BOT_CONTEXT_CACHE_MINUTES` 未交互、供应商缓存肯定已冷却时，冻结前缀会重建为最新的预设轮数。输入超出 `AI_PROVIDER_MAX_INPUT_CHARS` 时优先丢弃最旧历史。
- 每次成功 LLM 调用都会记录 `ai_usage`，包含供应商返回的 `input`、`output`、`cache_read`、`cache_write`；同时记录包含完整模型输出的 `ai_generated`。任何拥有 Cloudflare 可观测性日志权限的人都能读取这些输出。prompt、请求体和凭据不会被记录。缓存效果应以 `ai_usage` 为准。
- 支持 Anthropic Messages API 和 OpenAI 兼容聊天端点。
- 生图命令默认为 `【bot】画：<描述>`。机器人生成图片后用主写凭据上传到 Discourse，并发布包含 `upload://` 的固定格式回复。默认使用 Workers AI 的 `@cf/black-forest-labs/flux-2-klein-4b`，也可切换到自建 OpenAI 兼容图片端点。
- 论坛深搜既支持严格命令 `【bot】搜：<问题>`，也能识别 `搜一搜`、`帮我查`、`有没有关于...` 等明确自然语言搜索意图，并直接进入搜索流水线，不先额外执行一次普通聊天决策。
- 不使用 Workers KV。

每轮最多扫描 50 个帖子 ID、处理 5 个尚未解决的真实触发候选、读取 3 个话题分页，并执行 3 次 raw-post 回退。已经记录为 resolved/unknown 的触发帖可以推进 cursor，但不消耗 5 个候选的工作预算。遇到尚未处理的流项目或第 6 个真实候选时立即停止，cursor 不会越过未完成工作。

## 对话上下文

- AI 接收当前帖子和同一用户最近 5 轮成功对话，全部明确标记为不可信数据。当前帖子与历史冲突时以当前帖子为准。
- 模型不会提取、更新、删除或搜索长期记忆，只返回论坛回复正文，从而避免旧版 `memory_updates` 结构化输出失败。
- 论坛回帖成功后，D1 保存源帖和干净的 AI 正文；签名与 `（ai生成）` 标记不会进入后续对话上下文。
- D1 最多保留 50 轮用于运维追溯，prompt 输入只使用最近 5 轮，并继续受 `AI_PROVIDER_MAX_INPUT_CHARS` 限制。
- 旧 `memories` 数据和辅助代码仍保留以便回滚或未来重新设计长期记忆，但当前轮询路径不会读取或写入这些数据。

## 图片生成

- 严格命令格式为 `BOT_TRIGGER_WORD` + `BOT_IMAGE_COMMAND` + 全角或半角冒号，例如 `【bot】画：一只在太空里的猫`。没有冒号的 `【bot】画完了没` 仍按普通聊天处理；描述为空也回退到聊天。将 `BOT_IMAGE_COMMAND` 设为空字符串可关闭该命令。
- `BOT_IMAGE_PROVIDER` 未设置时，如果同时存在 `BOT_IMAGE_API_URL` 和 `BOT_IMAGE_API_KEY`，默认使用自建端点；否则在存在 `AI` binding 时使用 Workers AI。也可显式设为 `workersai`、`openai` 或 `off`。
- Workers AI 调用 `env.AI.run(BOT_IMAGE_MODEL, { multipart })`，FLUX.2 表单包含 prompt、width、height，返回 `{ image: <base64> }`，不需要 API key。以 1024×1024 的 flux-2-klein-4b 为例，每张约消耗 104 Neurons。
- Workers AI binding 没有 abort 句柄，因此 `BOT_IMAGE_TIMEOUT_MS` 通过竞速实现：超时后立即释放租约并进入退避，尚未结束的底层调用会在后台自行结束。
- OpenAI 兼容端点向 `BOT_IMAGE_API_URL` 发送 `{ model, prompt, n: 1, size? }`，使用 `BOT_IMAGE_API_KEY` 鉴权，支持 `data[0].b64_json` 或 `data[0].url` 响应。
- 图片描述会折叠空白并截断到 300 字符，直接作为 prompt。FLUX.2 可理解中文，不额外消耗一次翻译 LLM 调用。
- 图片字节会通过魔数检查 MIME 类型，再用主写凭据提交到 `POST /uploads.json`。回复中的 `![AI 生成图片](upload://…)` 由 coordinator 使用校验过的 short URL、`BOT_IMAGE_CAPTION`、签名和 AI 标记拼装。图片命令不会调用文本 LLM。
- 图片额度按尝试而非成功计数，使用 Durable Object 中的 `img-rate:<hour>` 和 `img-day-rate:<day>`，上限由 `BOT_MAX_IMAGES_PER_HOUR` 与 `BOT_MAX_IMAGES_PER_DAY` 控制。代码默认值为 2/10，当前发布配置为 30/90。按每张约 104 Neurons 计算，最多约 3,120 Neurons/小时、9,360 Neurons/天，约占每日 10,000 免费额度的 94%。
- 图片回复也消耗 `BOT_MAX_REPLIES_PER_HOUR`。恢复每小时 3 条的生产回帖上限前，应同时检查图片额度，否则图片实际上也会被限制为每小时 3 条。
- provider 或上传接口返回非 429 的 4xx 时，候选会以 `image_failed` 终局解决；网络错误、超时、429 和 5xx 会释放租约并按退避重试。
- 校验过的图片 short URL 会在论坛 POST 前写入 `pending_replies`（迁移 `0004`）。如果发帖遇到可重试错误，后续直接重发已上传的图片，不会再次生成。
- 图片功能未配置、缺少 binding 或配置无效时，图片命令降级到普通聊天，并记录 `image_unavailable` 或 `image_config_invalid`；文本回复路径不受影响。

## 论坛深搜

- 严格命令格式为 `BOT_TRIGGER_WORD` + `BOT_SEARCH_COMMAND` + 全角或半角冒号，例如 `【bot】搜：食堂哪个窗口好吃`。`搜一搜`、`帮我查`、`查找`、`有没有关于...` 等明确意图也会直接进入搜索；`不用搜` 等否定表达仍按普通聊天处理。
- `BOT_SEARCH_COMMAND` 不得与 `BOT_IMAGE_COMMAND` 相同。
- 流水线为：1 次规划 LLM 调用，容错提取 JSON → 最多 3 个 `/search.json` 查询 → 读取最多 4 个唯一话题，每个话题首屏最多 5 个帖子、每段摘录最多 600 字符、材料总预算约 6,000 字符 → 1 次综合 LLM 调用，生成不超过 650 字符并使用 `[n]` 引用的报告。
- 报告可使用论坛支持的 Markdown、链接、图片、HTML 和 BBCode。规划器可以使用 `topic:`、`order:likes`、`with:images`、`in:title` 等 Discourse 运算符；疑似短用户名会确定性补充 `@name` 和 `user:name` 查询。
- coordinator 会追加可信的 `相关讨论：` 链接列表。链接只使用固定论坛域名、数字话题 ID 和清理过的标题；标题会移除括号、方括号和控制字符，最多 120 字符，总计最多 5 个引用。模型自己生成的合法链接和排版会保留。
- 组合结果超长时，先移除相关性最低的可信引用，再截断报告正文，最后才应用全局回复长度限制。
- 降级顺序为：规划失败时直接搜索原问题；读取话题失败时保留标题和搜索摘要；综合失败、仍输出工具请求或协议无效时，使用确定性说明并附真实链接；完全无结果时发送确定性的“未找到”回复。
- 只有所有查询都因网络、429 或 5xx 失败时才释放租约并进入退避重试。
- 搜索额度按尝试计数，使用 `search-rate:<hour>` 和 `search-day-rate:<day>`，由 `BOT_MAX_SEARCHES_PER_HOUR` 与 `BOT_MAX_SEARCHES_PER_DAY` 控制。代码默认值为 4/20，当前发布配置为 10/100。
- 每轮 poll 最多处理 1 个搜索候选，使最坏情况下约 2.5 分钟的网络等待仍位于 5 分钟 prepare 租约和 15 分钟 Cron 墙钟限制内。
- LLM、图片和 Discourse 请求分别受 `AI_PROVIDER_TIMEOUT_MS`、`BOT_IMAGE_TIMEOUT_MS`、`BOT_DISCOURSE_TIMEOUT_MS` 限制。图片或搜索链路超时时会发布 `BOT_TEXT_IMAGE_TIMEOUT` / `BOT_TEXT_SEARCH_TIMEOUT` 等确定性提示，而不是静默挂起。
- 所有可发布的降级文案都可通过 `BOT_TEXT_*` 覆盖，长度上限为 200 字符；无效配置回退到代码默认值。
- 搜索报告和引用会在论坛 POST 前写入 `pending_replies`（迁移 `0005`）。可重试的发帖失败会重发同一份报告，不重新执行搜索流水线。

## 会话内工具

- 普通聊天中，模型可以返回单行工具请求：用户明确想看图片时返回 `{"tool":"image","input":"…"}`；问题依赖社区人物、事件、帖子或黑话时返回 `{"tool":"search","input":"…"}`。
- 工具协议位于可缓存的 system prompt 中。`BOT_TOOL_IMAGE_ENABLED` 和 `BOT_TOOL_SEARCH_ENABLED` 可分别关闭工具。
- 工具解析要求完整输出严格等于一个符合 schema 的 JSON 对象，允许外层代码块。其他内容按普通回复处理；能解析但既不是兼容回复结构、也不是工具请求的对象属于格式错误并重试，因此工具 JSON 不会泄漏到论坛。
- 候选仍先消耗 AI 尝试额度。模型请求工具后，poll 调用 coordinator 的 `/consume-image-budget` 或 `/consume-search-budget`，原子消耗与直接命令相同的图片/搜索额度。429 会降级为确定性回复并记录 `tool_*_budget_denied`。
- 图片工具与 `画：` 命令使用完全相同的生成、上传和回复流程，每轮 poll 最多执行 2 次。
- 搜索工具最多执行 `BOT_TOOL_SEARCH_ROUNDS` 轮，合法范围 1–3，默认 2。每轮消耗一次搜索额度和一次 LLM 调用，将材料追加到 `SEARCH_MATERIALS`，模型可以直接回答或在剩余轮次中提交新的关键词。
- 轮次和禁止重复查询的要求放在最终消息的 `SYSTEM_DIRECTIVE` 中，system prompt 始终逐字节一致。
- 如果模型只说“再换关键词搜一轮”却没有输出工具 JSON，系统会强制它在真正调用工具和基于现有材料直接回答之间做出选择。仍然只承诺搜索的文本会在承诺处截断或进入最终 grounded 调用，不会把无法兑现的搜索承诺发布到论坛。
- 所有搜索轮次结束后，最终回答必须来自禁止工具的 grounded 调用，只能依据当前消息实际附带的 `SEARCH_MATERIALS`。如果仍输出工具 JSON、继续搜索的承诺或不安全正文，最多再执行一次强制写报告调用，之后才使用确定性降级。
- 直接聊天也使用同一搜索承诺拦截逻辑。只有当前消息实际附带的材料才算搜索结果，模型不能根据历史中的虚构搜索说法声称“之前搜过”。
- 最终回答保留人设风格，coordinator 追加去重后的真实引用链接。每轮 poll 的 1 个搜索候选上限由直接搜索和会话内搜索共享；它限制候选数，不限制该候选内部的搜索轮数。

## 安全与失败语义

- `BOT_DRY_RUN_DEFAULT=true` 是停机模式。scheduled 入口会在 Durable Object、Discourse、D1 和 AI I/O 之前退出，也不会改变生产 cursor。
- 准入会在 D1/AI 前创建原子的源帖租约。重叠 poll 不会为同一源帖再次消耗 AI 尝试，execute 必须持有匹配且未过期的 token。
- AI 输出就是回复正文。论坛支持的 Markdown、引用、链接（包括外部链接）、图片、HTML、BBCode、代码块和列表均可发布。
- coordinator 只拒绝空正文、控制字符和包含机器人触发词的正文；搜索终局还会单独拒绝工具 JSON 和无法兑现的继续搜索承诺。
- 发帖或终局忘记候选前，coordinator 会重新读取源帖并核对话题、楼层号、数字用户 ID、触发词、机器人归属、raw hash 和可用修订号。源帖被编辑或删除时直接终局解决，不发帖也不修改对话记忆。
- AI 明确拒答属于终局跳过。D1 上下文、AI 网络、超时、provider 和空输出错误会保留当前候选并启动持久化退避。
- 默认轮询退避为 1、2、4、8、16、30、60 分钟，可通过 `BOT_BACKOFF_MINUTES` 配置。Discourse、AI 和 prepare 的 429 会遵守 `Retry-After`。退避重置按故障代次匹配，旧 poll 的成功结果不能清除更新的故障。
- 发帖尝试后的 Discourse 网络错误、不可读响应和 5xx 会标记为永久 `unknown`，防止不确定是否成功时重复发帖。401/403/408/409/425/429 会释放尝试并退避重试，其他语义明确的 4xx 才会终局跳过。
- cursor 写入保持单调。V2 cursor 会依据当前流重新定位；流压缩不会静默跳帖；旧数字 cursor 的分页定位状态会持久化，无需 D1 migration。
- 只有确认论坛发帖成功后才写入对话历史。发帖成功后的 D1 失败只记录日志，不会让论坛帖子进入重试。
- 论坛 POST 前，已校验回复会写入 D1 的 `pending_replies`。可重试的 POST 失败会在后续 poll 重发完全相同的草稿，不再调用 AI；该 prepare 标记为 `deferred`，不消耗每小时 AI 尝试额度。源帖 hash 改变、候选终局解决或草稿超过 24 小时都会使草稿失效。
- 应用日志不记录 prompt、请求体、对话记忆和凭据。`ai_generated` 会主动记录完整模型输出，因此 Cloudflare 可观测性权限应按论坛内容权限管理。
- 只读 Discourse 请求可以在主凭据和可选副凭据间轮换。主凭据遇到 401/403/429 时只故障转移一次，日志只包含凭据 slot、操作名、状态码和 `Retry-After`。论坛写入始终只使用主凭据，绝不会使用副凭据自动重放。

## 配置

`wrangler.toml` 是部署者私有文件，并已被 `.gitignore` 排除。它可能包含人设、provider 网关、D1 database ID 和话题 ID。首次使用时复制 `wrangler.toml.example` 为 `wrangler.toml`，填写所有 `<PLACEHOLDER>`。

非敏感配置放在 `[vars]`，密钥放在 Cloudflare secrets。var 与 secret 对同一个名称共享命名空间，不要同时配置同名值。

以下是主要配置示例，完整列表见 `wrangler.toml.example`：

```toml
BOT_DRY_RUN_DEFAULT = "true"
BOT_MAX_REPLY_CHARS = "1000"
BOT_MAX_REPLIES_PER_HOUR = "3"
BOT_MAX_AI_ATTEMPTS_PER_HOUR = "6"
BOT_MAX_CANDIDATE_ATTEMPTS = "3"
BOT_TOPIC_COOLDOWN_SECONDS = "3600"
BOT_AUTO_REPLY_TOPIC_ID = ""
BOT_TRIGGER_WORD = ""
BOT_REPLY_SIGNATURE = ""
BOT_AI_MARKER = "（ai生成）"
BOT_BACKOFF_MINUTES = "1,2,4,8,16,30,60"
BOT_CONTEXT_ROUNDS = "5"
BOT_CONTEXT_CACHE_MINUTES = "120"
BOT_IMAGE_PROVIDER = "workersai"
BOT_IMAGE_MODEL = "@cf/black-forest-labs/flux-2-klein-4b"
BOT_IMAGE_COMMAND = "画"
BOT_IMAGE_CAPTION = "画好了～"
BOT_IMAGE_SIZE = "1024x1024"
BOT_MAX_IMAGES_PER_HOUR = "30"
BOT_MAX_IMAGES_PER_DAY = "90"
BOT_SEARCH_COMMAND = "搜"
BOT_MAX_SEARCHES_PER_HOUR = "10"
BOT_MAX_SEARCHES_PER_DAY = "100"
BOT_TOOL_IMAGE_ENABLED = "true"
BOT_TOOL_SEARCH_ENABLED = "true"
BOT_TOOL_SEARCH_ROUNDS = "2"
BOT_DISCOURSE_TIMEOUT_MS = "20000"
BOT_TEXT_IMAGE_TIMEOUT = "画图超时了，稍后再让窝画一次 :weary_cat:"
BOT_TEXT_SEARCH_TIMEOUT = "搜索超时了，稍后再问窝一次 :weary_cat:"
# 还包括 BOT_TEXT_IMAGE_FAILED / _SEARCH_FALLBACK / _SEARCH_NO_RESULTS /
# _SEARCH_LINKS_ONLY / _TOOL_IMAGE_UNAVAILABLE / _TOOL_IMAGE_BUSY /
# _TOOL_SEARCH_UNAVAILABLE / _TOOL_SEARCH_BUSY / _TOOL_DISABLED
```

`BOT_AI_MARKER` 会追加到每条机器人回复中，也是机器人识别自己帖子的依据。这里不使用 Discourse 的 `yours` 字段，因为该字段也会把密钥所有者手动发布的帖子标记为自己。

`BOT_MAX_CANDIDATE_ATTEMPTS` 限制同一源帖修订版最多执行的真实处理尝试数。达到上限后发布确定性失败提示，避免坏候选永久重试。

`BOT_BACKOFF_MINUTES` 是每次故障后的分钟退避序列。测试部署可以暂时缩短，例如 `"0,0,0,0,0,0,0"` 表示每个 Cron 分钟都可重试并关闭退避门控，正式上线前应恢复默认值。

`BOT_TOPIC_COOLDOWN_SECONDS=0` 会关闭话题冷却并忽略已有的过期冷却状态，仅适合测试；正式上线前应恢复生产值。

### 自定义人设

`BOT_SYSTEM_PROMPT` 是 AI 人设。留空时使用代码内置的保守默认值。机器人会在其后统一添加对话上下文安全规则和工具协议。

部署后应保持人设逐字节稳定，因为供应商前缀缓存依赖该静态内容。可选择以下一种方式：

1. 将不敏感的人设作为 TOML 多行字符串写入 `wrangler.toml`。
2. 在 TOML 中保持空字符串，将人设存入已忽略的本地文件并作为 secret 部署：

```bash
npx wrangler secret put BOT_SYSTEM_PROMPT < myprompt.md
```

不要同时设置同名 var 和 secret。预制人设位于 [`prompts/`](./prompts/README.md)。

### 监听话题

`BOT_AUTO_REPLY_TOPIC_ID` 和 `BOT_TRIGGER_WORD` 必须同时为空或同时配置。话题 ID 支持逗号分隔：

```toml
BOT_AUTO_REPLY_TOPIC_ID = "12345,67890"
BOT_TRIGGER_WORD = "【bot】"
```

### Secrets

只在 Cloudflare 中设置密钥，不要把值写入 `wrangler.toml`、日志、健康检查、示例或版本库：

```bash
npx wrangler secret put DISCOURSE_USER_API_KEY
npx wrangler secret put DISCOURSE_USER_API_CLIENT_ID            # 鉴权方式需要时设置
npx wrangler secret put DISCOURSE_USER_API_KEY_SECONDARY        # 可选，仅用于 GET 轮换
npx wrangler secret put DISCOURSE_USER_API_CLIENT_ID_SECONDARY  # 可选，与副 key 配套
npx wrangler secret put AI_PROVIDER_API_KEY
npx wrangler secret put BOT_IMAGE_API_KEY   # 可选，仅用于自建图片端点
npx wrangler secret put BOT_SYSTEM_PROMPT   # 可选，人设不放在 TOML 时使用
npx wrangler secret list
```

`DISCOURSE_USER_API_CLIENT_ID` 及副凭据对应字段在代码中兼容但不是强制项。副凭据只用于 GET；主凭据始终是唯一写入身份。本版本不再使用 `BOT_ADMIN_TOKEN`。

本地开发使用已忽略的 `.dev.vars`，变量名与上方 secrets 相同，文件权限应设为 mode 600。当前 Wrangler 工具链建议使用 Node.js 22 或更新版本。

### 自建图片端点

切换到 OpenAI 兼容图片端点时，在 `wrangler.toml` 中填写 provider、URL 和模型，API key 仍使用 secret：

```toml
BOT_IMAGE_PROVIDER = "openai"
BOT_IMAGE_API_URL = "https://your-relay.example/v1/images/generations"
BOT_IMAGE_MODEL = "your-image-model"
BOT_IMAGE_AUTH_HEADER = "Authorization"   # 也可以是 x-api-key
BOT_IMAGE_AUTH_SCHEME = "Bearer"          # raw-key header 时留空
```

## 数据兼容与升级

- 原地升级时保留现有 `BOT_MEMORY` D1 数据库。
- 新数据库依次应用 `0001_user_memory.sql`、`0002_pending_replies.sql`、`0003_context_anchor.sql`、`0004_image_pending.sql`、`0005_search_refs.sql`。
- 已有长期记忆行会保留，但当前轮询路径忽略它们，无需删除数据。
- 保持 `BOT_COORDINATOR` binding、`ReplyCoordinator` 类、`global-reply-coordinator` 实例名和已应用的 `v1` SQLite Durable Object migration 不变。
- 现有回帖、冷却、每小时额度和 unknown 记录继续使用原 key。
- 旧数字 cursor 每轮最多读取 3 个话题分页进行定位，下一页状态写入 Durable Object。定位成功后在同一 key 下替换为 `{ version: 2, lastPostId, lastPostNumber, streamIndex }`；定位失败不会猜测或推进 cursor。
- 新 Worker 不再绑定或读取 KV。升级时可保留旧 KV namespace 一个回滚观察窗口，确认无需回滚后再手动删除。

## 安装与验证

使用代码 agent 自助部署时，建议从 [`skills/deploy-bot/SKILL.md`](./skills/deploy-bot/SKILL.md) 开始。该技能涵盖前置条件、配置、secrets、D1、dry-run、验证、升级和回滚。

安装依赖。仅在新建数据库时初始化本地和远端 schema：

```bash
npm install
npm run db:migrate:local
npm run db:migrate:remote
```

发布包验收：

```bash
npm run typecheck
npm run deploy -- --dry-run
```

要求 TypeScript 零诊断、无 KV binding，压缩后的 Worker 小于项目 250 KiB 回归阈值。Cloudflare 免费计划的压缩包上限为 3 MiB。自动化测试在开发源仓完成，不随该发布目录分发。

健康检查：

```bash
curl https://<worker-host>/health
```

配置完整时返回 HTTP 200 和 `ready: true`；缺少配置时返回 503，只列出缺失的 binding、配置或 secret 名称。健康检查不会访问 Discourse、AI、D1 或 Durable Object。`image_provider` 仅依据配置返回 `workersai`、`openai`、`off` 或 `invalid`。

## 上线流程

1. 确认社区授权、专用 Discourse 写凭据、D1 database ID 和所有必需 secrets。
2. 运行 typecheck 和 Wrangler dry-run。
3. 配置话题与触发词，将 `BOT_DRY_RUN_DEFAULT` 设为 `true` 后部署。
4. 观察至少 10 个一分钟 Cron 窗口。dry-run 期间必须没有 Discourse、AI、D1、Durable Object 写入或 KV 操作。
5. 将 `BOT_DRY_RUN_DEFAULT` 设为 `false` 后重新部署。
6. 先观察一段没有新帖的时间：空 poll 应只读取一次话题，不调用 AI、D1 或论坛 POST。
7. 在授权话题发布一条触发帖。确认两分钟内检测到、只调用一次 AI、只产生一条直接回复和一条 D1 对话，并在至少两个后续 Cron 窗口内没有重复回复。
8. 分别验证 `画：`、`搜：` 和会话内工具路径。
9. 按 `CLOUDFLARE_FREE_TIER.md` 的告警线观察账户级 Workers、D1、Durable Objects 和 Logs 用量 24 小时。
10. 经过回滚观察窗口后，删除仍然存在的旧 `BOT_ADMIN_TOKEN` secret 和退役 KV namespace。

旧版 `/dry-run`、`/reply`、`/triggered-reply`、`/ai/generate`、`/memory`、`/reply-status`、`/resolve-unknown` 接口已经移除，始终返回 404。

## 本地控制面板

```bash
npm run panel          # http://127.0.0.1:8788
```

`panel/server.mjs` 和 `panel/index.html` 构成一个零依赖的本地运维面板，只监听 `127.0.0.1`，不会上传到 Cloudflare。Wrangler 只打包 `src/index.ts` 的 import graph，因此 `panel/` 保持在本地。

面板始终显示状态、生产就绪检查和操作区；远端 D1 统计与待发草稿、`wrangler deployments list`、实时 `wrangler tail` 日志默认折叠，展开时才加载。日志流最多保持 10 分钟，折叠后会断开连接。

dry-run 切换、部署和回滚都要求输入确认词。可在 `panel/config.json` 中设置 `{"allow_deploy": false}` 关闭写操作，格式参考 `panel/config.example.json`。

## 配套技能与文档

- 根目录 `SKILL.md`：供代码 agent 修改本发布包时使用，包含架构地图、typecheck/dry-run 门禁、安全不变式、改动落点、日志事件和发布检查单。
- `skills/deploy-bot/SKILL.md`：供自部署用户或代码 agent 使用，覆盖配置、secrets、D1、dry-run、上线验证、升级、回滚与排障。
- `CLOUDFLARE_FREE_TIER.md`：免费额度预算和告警线。
- `CLOUDFLARE_TIERS.md`：对比免费计划与 Workers Paid，并列出生图等服务的成本参考。

## 发布检查单

1. `npm run typecheck` 零诊断。
2. `npm run deploy -- --dry-run` 成功，gzip 小于 250 KiB，且没有 KV binding。
3. `git diff --check` 无空白错误或冲突标记。
4. D1 migrations 已应用到远端。
5. `npx wrangler secret list` 能看到必需 secret 名称，但不打印任何值。
6. README、`CLOUDFLARE_FREE_TIER.md`、`DEV_PROGRESS.md` 和配置模板中的限额说明一致。
7. 部署后分别验证普通回复、`画：`、`搜：` 和会话内工具，并观察一轮干净的 `poll_result`。
8. 24 小时后按 `CLOUDFLARE_FREE_TIER.md` 核对账户用量。

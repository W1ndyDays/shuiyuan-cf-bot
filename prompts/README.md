# 预制人设提示词（BOT_SYSTEM_PROMPT）

给自部署用户的两份开箱即用人设，改完贴进 `wrangler.toml` 即可：

| 文件 | 用途 |
|---|---|
| [`shuiyuan-persona.md`](./shuiyuan-persona.md) | 水源社区（shuiyuan.sjtu.edu.cn）风格完整版，按常见水楼、日记楼和灌水楼的语言风格提炼 |
| [`generic-persona-template.md`](./generic-persona-template.md) | 通用 Discourse 社区占位符模板，按自己社区填空 |

想为自己的社区采样语言风格，应只读查看目标社区的公开帖子，并在获得授权后再把总结出的语言特征写进人设；不要把真实用户名、帖子原文或访问凭据放入发布仓库。

## 安装方法

两种方式二选一：

**(a) 直接写入配置**（适合人设不含敏感信息、不介意入库的部署）：

把选中的提示词正文（不含说明部分）作为三引号字符串贴进 `wrangler.toml`：

```toml
BOT_SYSTEM_PROMPT = """
（这里粘贴提示词正文）
"""
```

**(b) 以 secret 部署**（推荐，人设不进入仓库）：

保持 `wrangler.toml` 里 `BOT_SYSTEM_PROMPT = ""`，把提示词正文存为 `myprompt.md`（已被 `.gitignore` 覆盖），然后：

```bash
npx wrangler secret put BOT_SYSTEM_PROMPT < myprompt.md
```

TOML 三引号字符串里**不要再出现 `"""`**；正文里保留换行没问题。留空则使用代码内置的保守默认人设。

## 写自定义人设前必须知道的约束

1. **系统会自动附加的规则不用你写**：不可信数据上下文规则、"我是bot"身份保护、论坛排版与工具协议——`ai.ts` 会在你的人设后面统一拼接。人设只管"性格与语言习惯"。
2. **工具 JSON 不能进入正文**：普通回复可以使用论坛支持的 Markdown、链接、图片、HTML、BBCode、引用和代码块；只有工具请求必须单独输出为 JSON，并由机器人内部执行后再生成正文。
3. 每条回复末尾会自动追加 `BOT_AI_MARKER`（默认 `（ai生成）`），机器人靠它识别自己的帖子；人设不用提。
4. 回复长度受 `BOT_MAX_REPLY_CHARS`（默认 1000）约束，人设里的篇幅建议应低于这个值。
5. 人设是**跨用户共享的缓存前缀**：部署后尽量别频繁改动，否则 provider 前缀缓存每次都冷启动。
6. 表情用 Discourse 的 `:name:` 格式；自定义表情各站不同（水源有 `:hiro_thumb:`、`:kasumi_shocked:` 等），换站部署时先确认表情名存在。

# Cloudflare 收费层级参考（本机器人视角）

核对于 2026-08-17。Cloudflare 定价会变，动手前以文末官方链接为准。免费额度的**项目级**预算与告警线在 `CLOUDFLARE_FREE_TIER.md`，本文只回答"要不要付费、付了有什么"。

## 结论先行

按本项目默认限额运行**完全落在免费层**：cron 1,440 次调用/天（免费层 10 万次/天的 1.4%）、D1 与 Durable Object 用量低两个数量级以上、生图 ≤90 张/天 ≈ 9,360 Neurons（免费 1 万 Neurons/天的 94%，这是唯一接近上限的资源）。**不需要为跑起来付费**；$5/月的 Workers Paid 买的是余量与安心，不是入场券。

## 两档对比（仅列本项目触达的服务）

| 服务 | 免费层 | Workers Paid（$5/月起，含量） | 超出单价 |
|---|---|---|---|
| Workers 请求 | 10 万次/天 | 1,000 万次/月 | $0.30/百万次 |
| Workers CPU | 10 ms/次调用 | 3,000 万 CPU-ms/月 | $0.02/百万 CPU-ms |
| Cron 触发 | 墙钟上限 15 分钟（两档相同） | 同左；CPU 上限从 10 ms/次 提到默认 30 s/次（可配） | — |
| D1 | 读 500 万行/天、写 10 万行/天、5 GB | 读 250 亿行/月、写 5,000 万行/月、5 GB | 读 $0.001/百万行、写 $1.00/百万行、存储 $0.75/GB-月 |
| Durable Objects（SQLite 后端） | 10 万请求/天、读 500 万行/天、写 10 万行/天、5 GB | 100 万请求/月 + 40 万 GB-s 时长 | 请求 $0.15/百万、时长 $12.50/百万 GB-s、写 $1/百万行、读 $0.20/百万行 |
| Workers AI（Neurons） | 1 万 Neurons/天 | 同样的 1 万/天免费额 | $0.011/千 Neurons |
| Workers Logs | 20 万事件/天 | 2,000 万事件/月 | $0.60/百万事件 |

注：DO 需要 SQLite 存储后端才能留在免费层——本项目 `wrangler.toml` 已如此配置，迁移到 KeyValue 后端会直接产生时长计费。

## 什么时候考虑 $5/月

1. **CPU 余量焦虑**：免费层 10 ms/次是硬线；本项目最重的路径（1–2 MB PNG 的 base64 + 哈希）已在生产验证过关，但如果你的改动让 `exceeded_cpu` 出现在日志里，付费层默认 30 s/次的上限直接消掉这类失败。
2. **账号共享**：免费额度按**账号**计。同账号还有其它 Worker/页面在跑，日额度被分摊（尤其 Workers AI Neurons 与 DO 请求）时，$5 换月度大盘子。
3. **放开生图**：想超过 ~90 张/天，超出部分按 Neurons 计费（见下）。
4. **Logs 留存**：免费层留存短，长排障场景付费档更从容。

## 生图成本速算（付费档超出部分）

一张 1024² FLUX 图 ≈ 104 Neurons ≈ **$0.0011/张**。

| 日均生图 | 日 Neurons | 日成本 | 月成本（约） |
|---:|---:|---:|---:|
| ≤96 张 | ≤10,000 | $0（免费额内） | $0 |
| 200 张 | 20,800 | $0.119 | $3.6 |
| 500 张 | 52,000 | $0.462 | $13.9 |

## 不走 Cloudflare 账单的部分

- **LLM token**：文本回复、搜索规划/综合全部走你自己的 `AI_PROVIDER_API_KEY`，账单在 provider/网关侧；观察用量看日志里的 `ai_usage` 事件（input/output/cache_read/cache_write）。
- **Discourse 侧**：无费用，但受论坛自身限速约束（机器人已有退避与 Retry-After 处理）。

## 官方定价页

- Workers：https://developers.cloudflare.com/workers/platform/pricing/
- D1：https://developers.cloudflare.com/d1/platform/pricing/
- Durable Objects：https://developers.cloudflare.com/durable-objects/platform/pricing/
- Workers AI：https://developers.cloudflare.com/workers-ai/platform/pricing/
- Workers Logs：https://developers.cloudflare.com/workers/observability/logs/workers-logs/

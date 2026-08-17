# Cloudflare free-tier budget

Verified for this project on 2026-08-13. Cloudflare limits are account-shared and may change; recheck the official links before deployment or expansion.

## Deployed resources

- One Worker with one `* * * * *` Cron Trigger.
- One D1 binding (`BOT_MEMORY`).
- One SQLite-backed Durable Object class/binding and one named instance.
- One Workers AI binding (`AI`) used only for FLUX image generation on `画：` commands.
- No KV, R2, Queue, Vectorize, Browser Rendering, or static-assets binding.
- A single read-only HTTP endpoint: `GET /health`.

## Project hard budgets

| Resource | Project limit or acceptance target |
|---|---:|
| Worker/Cron invocations | About 1,440/day; target below 2,000/day |
| Worker subrequests | Normal path below 15; every bounded fallback path below 50 |
| Compressed bundle | Below 250 KiB regression threshold; Cloudflare Free ceiling 3 MiB |
| KV | 0 reads, writes, lists, and deletes |
| D1 empty poll | 0 reads and 0 writes |
| D1 admitted candidate | Two context queries; writes only after confirmed posting |
| Memory updates | At most 5 per successful reply |
| AI attempts | At most 6/hour and 144/day, reserved atomically with a per-source prepare lease before D1/AI |
| Image generations | At most 30/hour and 90/day (attempts); ~104 neurons per 1024² image, so the worst case is ~9,360 neurons/day (about 94% of the 10,000/day Workers AI free allowance) |
| Search candidates | At most 10/hour and 100/day (attempts; one conversational candidate may spend up to `BOT_TOOL_SEARCH_ROUNDS` attempts), one candidate per poll run; each adds ≤3 text-LLM calls and ≤14 forum GETs (~23 subrequests, no neurons) |
| Successful replies | At most 3/hour and 72/day; topic cooldown normally lowers this |
| Durable Object requests | Empty poll target 2 state reads; admitted candidates add prepare/execute and occasional release/resolve calls; estimated below 15,000/day |
| Discourse | No-new-post target 1 topic GET/minute; at most 3 page GETs, 3 raw fallbacks, and 1 POST per success |
| Application logs | Empty poll 0; target below 2,000/day; no bodies, prompts, memories, or secrets |

The latest local `wrangler deploy --dry-run` result should be used as release evidence rather than a hard-coded historical size. The 250 KiB threshold leaves substantial margin below the official free-plan bundle limit.

## Workers and Cron

A one-minute Cron produces approximately:

```text
60 × 24 = 1,440 invocations/day
```

This is about 1.44% of the documented 100,000 dynamic requests/day Workers Free account allowance. External `fetch()` calls count as subrequests and remain subject to both Cloudflare's per-invocation limit and Shuiyuan's own rate limiting.

Dry-run mode exits before any storage or external I/O. Live empty polls make one Discourse topic request and no D1 or AI request. Discourse reads, AI failures, and malformed AI output start persisted backoff; 429 uses `Retry-After`, otherwise delays are capped at 60 minutes.

## D1

D1 stores stable numeric user identity, at most 20 long-term memories, and the latest 50 conversations per user. A normal successful reply can write one user, one conversation, up to five memory upserts, and two bounded cleanup statements. A targeted forget deletes recent conversations plus the selected keys; a full clear deletes the user's conversation, memory, and identity rows. Empty polls do not access D1, and blocked candidates are rejected before D1.

The documented D1 Free account allowances include 5 million rows read/day, 100,000 rows written/day, and 5 GB total storage, subject to current Cloudflare terms and account-level sharing. This project's bounded reply and memory limits are far below those values under normal operation.

## Durable Objects

The existing singleton `global-reply-coordinator` uses the SQLite storage backend required by the free plan. It holds idempotency/unknown records, short-lived prepare leases, cooldown, hourly success count, hourly AI-attempt count, monotonic versioned cursor and legacy migration progress, and generation-aware poll backoff.

The documented Free allowances include 100,000 Durable Object requests/day, 5 million SQLite rows read/day, 100,000 rows written/day, and 5 GB SQLite storage, shared at account scope. The project estimate of at most roughly 11,520 requests/day leaves headroom, but other account workloads must be included.

## Logs

Empty successful polls emit no application log. Logs are limited to state changes and concise identifiers such as source post ID, topic ID, error category, and counts. Never log credentials, post text, generated reply text, prompts, memory content, or provider response bodies.

The documented Workers Logs Free allowance is 200,000 events/day with short retention. The project target below 2,000 events/day is an operational budget, not a platform guarantee.

## Alert thresholds

Alert at 70% of the current account-level allowance, including every other workload in the account:

- Workers requests: 70,000/day.
- D1 rows read: 3.5 million/day.
- D1 rows written: 70,000/day.
- Durable Object requests: 70,000/day.
- Durable Object rows written: 70,000/day.
- Workers Logs: 140,000/day.
- Any storage capacity: 70%.

Also alert on project-specific violations: AI attempts above 144/day, image generations above 90/day, Workers AI neurons above 7,000/day (70% of the free allowance), search candidates above 100/day, successful replies above 72/day, any KV operation, compressed bundle at or above 250 KiB, or any Worker invocation approaching 50 subrequests.

## Release checks

1. `npm run typecheck`: zero diagnostics.
2. `npm run deploy -- --dry-run`: one Cron, one D1 binding, one SQLite Durable Object binding, no KV, gzip below 250 KiB. (The operator-private `wrangler.toml` is gitignored; a fresh clone uses `wrangler.toml.example`.)
3. `npx wrangler secret list`: `DISCOURSE_USER_API_KEY`, `AI_PROVIDER_API_KEY`, and optional read-secondary credentials; do not print values. (`BOT_SYSTEM_PROMPT` may also be a secret if the persona is not in `wrangler.toml`.)
4. Dry-run observation for at least ten Cron windows: zero external/storage I/O.
5. Live no-new-post observation for one hour: no more than about 60 topic GETs; zero AI, D1, and forum POSTs.
6. Controlled trigger: one AI call, one direct reply, one D1 conversation, and no duplicate.
7. 24-hour account dashboard review below the alert thresholds above.

## Official documentation

- Workers pricing: https://developers.cloudflare.com/workers/platform/pricing/
- Workers limits: https://developers.cloudflare.com/workers/platform/limits/
- Cron Triggers: https://developers.cloudflare.com/workers/configuration/cron-triggers/
- Workers Logs: https://developers.cloudflare.com/workers/observability/logs/workers-logs/
- D1 pricing: https://developers.cloudflare.com/d1/platform/pricing/
- D1 limits: https://developers.cloudflare.com/d1/platform/limits/
- Durable Objects pricing: https://developers.cloudflare.com/durable-objects/platform/pricing/
- Durable Objects limits: https://developers.cloudflare.com/durable-objects/platform/limits/

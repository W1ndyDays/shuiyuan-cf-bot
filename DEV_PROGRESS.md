# Shuiyuan Auto Reply Bot - Public Development Notes

This file is a public, deployment-independent summary. Operator-specific
worker names, URLs, resource IDs, topic IDs, post IDs, user IDs, gateway
addresses, and log excerpts intentionally do not belong here.

## Current release candidate

- Cloudflare Worker entrypoint: `src/index.ts`.
- Durable Object coordination covers leases, idempotency, cursors, retries,
  cooldowns, and attempt-based reply/AI/image/search budgets.
- D1 stores bounded conversation context and pending reply drafts. Drafts can
  be retried without regenerating the model response.
- Anthropic and OpenAI-compatible chat protocols are supported. Static system
  prompts and frozen conversation prefixes are arranged for provider caching.
- Successful model calls emit token-usage telemetry and the complete generated
  text to Cloudflare Observability. Prompts, request bodies, and credentials
  are not logged.
- Forum replies may use Markdown, quotes, links, images, HTML, BBCode, and
  code blocks. Tool JSON is executable protocol data only and is never posted
  as ordinary reply text.
- Search uses a bounded planner/search/read/synthesis pipeline. Conversational
  search inputs are normalized to forum keywords before the first request;
  the original wording is used only as a bounded fallback when necessary.
- Empty or malformed search responses are handled deterministically. Search
  promises that cannot be fulfilled are intercepted before posting.
- Image generation supports Workers AI and OpenAI-compatible providers, with
  MIME validation and bounded timeouts.
- Source posts are revalidated immediately before posting, including author,
  trigger, revision, and content hash checks.

## Release hygiene

- Copy `wrangler.toml.example` to a private `wrangler.toml` and fill in the
  operator's own resources. The private file, local persona, and `.dev.vars`
  are ignored and must never be committed.
- Store API credentials in Cloudflare Secrets (or a mode-600 local
  `.dev.vars`); never put secret values in examples, logs, or docs.
- Do not copy real forum usernames, post text, production URLs, deployment IDs,
  or observability output into this tree.
- Run the development-tree test suite before synchronization, then run the
  release package's TypeScript check, dry-run bundle, and `git diff --check`.

## Verification

The release directory is kept behaviorally aligned with the development
directory while retaining the generic `bot` identity and placeholder
deployment configuration. Numeric configuration values are intentionally
unchanged by the release preparation process.

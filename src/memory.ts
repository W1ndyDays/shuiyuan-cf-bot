import { MAX_CONVERSATIONS_PER_USER, MAX_MEMORIES_PER_USER, hasForgetOperation, isRecord, type ConversationContext, type Env, type MemoryContext, type MemoryUpdate, type SearchTopicRef, type SourcePost } from "./core.ts";

function db(env: Env): D1Database {
  if (!env.BOT_MEMORY) throw new Error("BOT_MEMORY is not configured");
  return env.BOT_MEMORY;
}

export async function loadMemoryContext(env: Env, userId: number): Promise<MemoryContext> {
  const database = db(env);
  const [memories, conversationContext] = await Promise.all([
    database.prepare("SELECT memory_key AS key, content FROM memories WHERE user_id = ? ORDER BY updated_at DESC, memory_key LIMIT ?").bind(userId, MAX_MEMORIES_PER_USER).all<{ key: string; content: string }>(),
    loadConversationContext(env, userId),
  ]);
  return { memories: memories.results ?? [], conversations: conversationContext.conversations };
}

type ConversationRow = { id: number; user_message: string; assistant_reply: string; created_at: string };

// Prefix-cache-friendly context. The oldest `rounds` conversations at the
// per-user anchor form a frozen prefix; newer rounds append after it, so one
// user's consecutive requests extend the prompt byte-for-byte instead of
// sliding the window (a sliding window changes the prompt from its first
// history block and defeats provider prefix caching). The anchor re-rolls to
// the newest preset rounds when the appended tail outgrows `rounds`, or when
// the conversation has been idle longer than `cacheMinutes` — by then the
// provider cache is certainly cold, so the re-roll is free.
export async function loadConversationContext(env: Env, userId: number, rounds: number = 5, cacheMinutes: number = 0): Promise<ConversationContext> {
  const database = db(env);
  const limit = Math.max(0, Math.floor(rounds));
  if (limit === 0) return { conversations: [] };
  const rows = await database.prepare(`SELECT id, user_message, assistant_reply, created_at FROM (
    SELECT id, user_message, assistant_reply, created_at FROM conversations WHERE user_id = ? ORDER BY id DESC LIMIT ?
  ) ORDER BY id ASC`).bind(userId, limit * 2).all<ConversationRow>();
  const history = rows.results ?? [];
  if (history.length === 0) return { conversations: [] };
  const anchorRows = await database.prepare("SELECT context_anchor_id FROM users WHERE user_id = ?").bind(userId).all<{ context_anchor_id: number | null }>();
  const anchor = anchorRows.results?.[0]?.context_anchor_id ?? null;
  const start = anchor === null ? -1 : history.findIndex((row) => row.id === anchor);
  const newest = history[history.length - 1];
  const idleMs = cacheMinutes * 60_000;
  const cacheMaybeWarm = cacheMinutes <= 0 || Date.parse(newest.created_at) >= Date.now() - idleMs;
  const liveCount = start >= 0 ? history.length - Math.min(start + limit, history.length) : 0;
  const selected = start >= 0 && cacheMaybeWarm && liveCount <= limit ? history.slice(start) : history.slice(-limit);
  if (selected[0].id !== anchor) await database.prepare("UPDATE users SET context_anchor_id = ? WHERE user_id = ?").bind(selected[0].id, userId).run();
  return { conversations: selected.map(({ user_message, assistant_reply }) => ({ user_message, assistant_reply })) };
}

// Forgetting is applied before a public acknowledgement is posted. Deleting one
// long-term fact also clears episodic history, because an old conversation could
// otherwise reintroduce the supposedly forgotten fact into the next AI prompt.
export async function applyForgetOperations(env: Env, userId: number, updates: MemoryUpdate[]): Promise<void> {
  if (!hasForgetOperation(updates)) return;
  const database = db(env);
  if (updates.some((update) => update.operation === "clear")) {
    await database.batch([
      database.prepare("DELETE FROM conversations WHERE user_id = ?").bind(userId),
      database.prepare("DELETE FROM memories WHERE user_id = ?").bind(userId),
      database.prepare("DELETE FROM users WHERE user_id = ?").bind(userId),
    ]);
    return;
  }
  await database.batch([
    database.prepare("DELETE FROM conversations WHERE user_id = ?").bind(userId),
    ...updates.filter((update): update is Extract<MemoryUpdate, { operation: "delete" }> => update.operation === "delete")
      .map((update) => database.prepare("DELETE FROM memories WHERE user_id = ? AND memory_key = ?").bind(userId, update.key)),
  ]);
}

export async function saveConversation(env: Env, source: SourcePost, reply: string, updates: MemoryUpdate[]): Promise<void> {
  if (updates.some((update) => update.operation === "clear")) return;
  const database = db(env);
  const now = new Date().toISOString();
  const forgetsHistory = hasForgetOperation(updates);
  const upserts = updates.filter((update): update is Extract<MemoryUpdate, { operation: "upsert" }> => update.operation === "upsert");
  const statements: D1PreparedStatement[] = [
    database.prepare(`INSERT INTO users (user_id, username, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET username = excluded.username, last_seen_at = excluded.last_seen_at`).bind(source.user_id, source.username, now, now),
    ...(!forgetsHistory ? [database.prepare(`INSERT INTO conversations (user_id, source_post_id, user_message, assistant_reply, created_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(source_post_id) DO NOTHING`).bind(source.user_id, source.id, source.raw, reply, now)] : []),
    ...upserts.map((memory) => database.prepare(`INSERT INTO memories (user_id, memory_key, content, source_post_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, memory_key) DO UPDATE SET content = excluded.content, source_post_id = excluded.source_post_id, updated_at = excluded.updated_at`)
      .bind(source.user_id, memory.key, memory.content, source.id, now, now)),
    database.prepare(`DELETE FROM memories WHERE user_id = ? AND memory_key NOT IN (
      SELECT memory_key FROM memories WHERE user_id = ? ORDER BY updated_at DESC, memory_key LIMIT ?
    )`).bind(source.user_id, source.user_id, MAX_MEMORIES_PER_USER),
    ...(!forgetsHistory ? [database.prepare(`DELETE FROM conversations WHERE user_id = ? AND id NOT IN (
      SELECT id FROM conversations WHERE user_id = ? ORDER BY id DESC LIMIT ?
    )`).bind(source.user_id, source.user_id, MAX_CONVERSATIONS_PER_USER)] : []),
  ];
  await database.batch(statements);
}

export async function saveConversationHistory(env: Env, source: SourcePost, reply: string): Promise<void> {
  const database = db(env);
  const now = new Date().toISOString();
  await database.batch([
    database.prepare(`INSERT INTO users (user_id, username, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET username = excluded.username, last_seen_at = excluded.last_seen_at`).bind(source.user_id, source.username, now, now),
    database.prepare(`INSERT INTO conversations (user_id, source_post_id, user_message, assistant_reply, created_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(source_post_id) DO NOTHING`).bind(source.user_id, source.id, source.raw, reply, now),
    database.prepare(`DELETE FROM conversations WHERE user_id = ? AND id NOT IN (
      SELECT id FROM conversations WHERE user_id = ? ORDER BY id DESC LIMIT ?
    )`).bind(source.user_id, source.user_id, MAX_CONVERSATIONS_PER_USER),
  ]);
}

export type PendingReply = { reply: string; sourceRawHash: string; imageShortUrl: string | null; searchRefs: SearchTopicRef[] | null };
const PENDING_REPLY_TTL_MS = 24 * 60 * 60 * 1000;

export async function loadPendingReply(env: Env, sourcePostId: number): Promise<PendingReply | null> {
  const result = await db(env).prepare("SELECT reply, source_raw_hash, image_short_url, search_refs FROM pending_replies WHERE source_post_id = ?").bind(sourcePostId).all<{ reply: string; source_raw_hash: string; image_short_url: string | null; search_refs: string | null }>();
  const row = (result.results ?? [])[0];
  return row ? { reply: row.reply, sourceRawHash: row.source_raw_hash, imageShortUrl: row.image_short_url ?? null, searchRefs: parseSearchRefs(row.search_refs) } : null;
}

// A corrupt or legacy refs blob is treated as "no refs": the search pipeline
// simply re-runs on the next poll instead of failing the candidate.
function parseSearchRefs(value: string | null): SearchTopicRef[] | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return null;
    const refs: SearchTopicRef[] = [];
    for (const item of parsed) {
      if (!isRecord(item) || typeof item.topicId !== "number" || typeof item.title !== "string") return null;
      refs.push({ topicId: item.topicId, title: item.title });
    }
    return refs;
  } catch { return null; }
}

// The validated reply is persisted before the forum POST so a rate-limited or
// otherwise retryable failure re-sends the same text on a later poll without a
// second AI call. An image draft also keeps its upload short_url and a search
// draft its topic references, so a retry re-posts the same reply without
// regenerating anything. Each save also purges expired drafts; no extra work.
export async function savePendingReply(env: Env, source: SourcePost, sourceRawHash: string, reply: string, imageShortUrl: string | null = null, searchRefs: SearchTopicRef[] | null = null): Promise<void> {
  const now = new Date().toISOString();
  await db(env).batch([
    db(env).prepare(`INSERT INTO pending_replies (source_post_id, topic_id, source_raw_hash, reply, image_short_url, search_refs, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_post_id) DO UPDATE SET source_raw_hash = excluded.source_raw_hash, reply = excluded.reply, image_short_url = excluded.image_short_url, search_refs = excluded.search_refs, created_at = excluded.created_at`)
      .bind(source.id, source.topic_id, sourceRawHash, reply, imageShortUrl, searchRefs === null ? null : JSON.stringify(searchRefs), now),
    db(env).prepare("DELETE FROM pending_replies WHERE created_at < ?").bind(new Date(Date.now() - PENDING_REPLY_TTL_MS).toISOString()),
  ]);
}

export async function deletePendingReply(env: Env, sourcePostId: number): Promise<void> {
  await db(env).prepare("DELETE FROM pending_replies WHERE source_post_id = ?").bind(sourcePostId).run();
}

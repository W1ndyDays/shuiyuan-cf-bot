import { baseUrl, HttpError, isRecord, isValidUploadShortUrl, logEvent, type Env, type SourcePost } from "./core.ts";

type CredentialSlot = "primary" | "secondary";
type DiscourseCredential = { slot: CredentialSlot; apiKey: string; clientId?: string };
type DiscourseRequestDetail = { operation: string; topic_id?: number; post_id?: number; page?: number };

const KEY_FAILOVER_STATUSES = new Set([401, 403, 429]);
let nextReadCredential = 0;

// A 429 cools the credential that received it for the server's Retry-After
// (bounded below), inside this isolate only: later requests skip cooling keys
// upfront instead of re-burning them against the same rate limit. When every
// credential usable for a request is cooling, the request fails fast with the
// shortest remaining Retry-After so the caller's normal 429 backoff semantics
// take over. Deliberately isolate-local (the Worker and the Durable Object each
// keep their own map) — persisting this would add an internal round trip to
// every forum request for a state that expires in minutes anyway.
const credentialCooldowns = new Map<CredentialSlot, number>();
const DEFAULT_COOLDOWN_SECONDS = 60;
const MAX_COOLDOWN_SECONDS = 3600;

export function resetCredentialCooldowns(): void { credentialCooldowns.clear(); }

function cooldownRemainingSeconds(slot: CredentialSlot): number {
  const until = credentialCooldowns.get(slot) ?? 0;
  return Math.max(0, Math.ceil((until - Date.now()) / 1000));
}

function startCredentialCooldown(slot: CredentialSlot, retryAfter: string | null, detail: DiscourseRequestDetail): void {
  const seconds = Math.min(parseRetryAfterSeconds(retryAfter) ?? DEFAULT_COOLDOWN_SECONDS, MAX_COOLDOWN_SECONDS);
  credentialCooldowns.set(slot, Date.now() + seconds * 1000);
  logEvent("discourse_credential_cooldown", { ...detail, credential: slot, retry_after: seconds });
}

// Retry-After may be delta-seconds or an HTTP-date (RFC 7231).
function parseRetryAfterSeconds(value: string | null): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^[0-9]+$/.test(trimmed)) { const seconds = Number(trimmed); return seconds > 0 ? seconds : null; }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return null;
  const seconds = Math.ceil((parsed - Date.now()) / 1000);
  return seconds > 0 ? seconds : null;
}

export function discourseHeaders(env: Env): Headers {
  return credentialHeaders(discourseCredentials(env)[0]);
}

function discourseCredentials(env: Env): DiscourseCredential[] {
  const primary = env.DISCOURSE_USER_API_KEY?.trim();
  if (!primary) throw new HttpError(503, "missing_discourse_key", "DISCOURSE_USER_API_KEY is not configured.");
  const credentials: DiscourseCredential[] = [{ slot: "primary", apiKey: primary, ...(env.DISCOURSE_USER_API_CLIENT_ID?.trim() ? { clientId: env.DISCOURSE_USER_API_CLIENT_ID.trim() } : {}) }];
  const secondary = env.DISCOURSE_USER_API_KEY_SECONDARY?.trim();
  if (secondary && secondary !== primary) credentials.push({ slot: "secondary", apiKey: secondary, ...(env.DISCOURSE_USER_API_CLIENT_ID_SECONDARY?.trim() ? { clientId: env.DISCOURSE_USER_API_CLIENT_ID_SECONDARY.trim() } : {}) });
  return credentials;
}

function credentialHeaders(credential: DiscourseCredential): Headers {
  const headers = new Headers({ Accept: "application/json", "Content-Type": "application/json", "User-Api-Key": credential.apiKey });
  if (credential.clientId) headers.set("User-Api-Client-Id", credential.clientId);
  return headers;
}

async function discourseFetch(env: Env, url: string, init: RequestInit, detail: DiscourseRequestDetail): Promise<Response> {
  const credentials = discourseCredentials(env);
  const method = (init.method ?? "GET").toUpperCase();
  // Writes stay pinned to the primary credential — a cooling primary fails fast
  // rather than silently switching the write identity to the read-only key.
  const pool = method === "GET" ? credentials : [credentials[0]];
  const usable = pool.filter((credential) => cooldownRemainingSeconds(credential.slot) === 0);
  if (usable.length === 0) {
    const shortest = Math.max(1, Math.min(...pool.map((credential) => cooldownRemainingSeconds(credential.slot))));
    throw new HttpError(429, "discourse_credentials_cooling", "Every usable Discourse credential is cooling down after a 429.", { "Retry-After": String(shortest) });
  }
  const mayRotate = method === "GET" && usable.length > 1;
  const start = mayRotate ? nextReadCredential++ % usable.length : 0;
  const ordered = mayRotate ? [usable[start], usable[(start + 1) % usable.length]] : [usable[0]];

  for (let attempt = 0; attempt < ordered.length; attempt += 1) {
    const credential = ordered[attempt];
    // A multipart upload body must keep the runtime-generated boundary, so the
    // JSON Content-Type header is dropped and only the credentials are attached.
    const headers = credentialHeaders(credential);
    if (init.body instanceof FormData) headers.delete("Content-Type");
    // Every Discourse call is bounded (BOT_DISCOURSE_TIMEOUT_MS, default 20s):
    // a hung forum must not hold a candidate until its lease expires.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), discourseTimeoutMs(env));
    let response: Response;
    try {
      response = await fetch(url, { ...init, headers, signal: init.signal ?? controller.signal });
    } catch (error) {
      clearTimeout(timer);
      if (controller.signal.aborted) {
        logEvent("discourse_timeout", { ...detail, credential: credential.slot });
        throw new HttpError(504, "discourse_timeout", "The Discourse request exceeded its time budget.");
      }
      logEvent("discourse_request_failed", { ...detail, credential: credential.slot, status: 0, retry_after: null, error: error instanceof Error ? error.message : String(error) });
      throw new HttpError(502, `${detail.operation}_unreachable`, "Discourse request failed before receiving a response.");
    } finally {
      clearTimeout(timer);
    }

    const retryAfter = response.headers.get("retry-after");
    if (response.status === 429) startCredentialCooldown(credential.slot, retryAfter, detail);
    const canFailOver = attempt + 1 < ordered.length && KEY_FAILOVER_STATUSES.has(response.status);
    if (canFailOver) {
      logEvent("discourse_key_failover", { ...detail, status: response.status, from_credential: credential.slot, to_credential: ordered[attempt + 1].slot, retry_after: retryAfter });
      await response.body?.cancel().catch(() => undefined);
      continue;
    }
    if (!response.ok) logEvent("discourse_request_failed", { ...detail, credential: credential.slot, status: response.status, retry_after: retryAfter, error: null });
    else if (attempt > 0) logEvent("discourse_key_failover_succeeded", { ...detail, credential: credential.slot, status: response.status });
    return response;
  }
  throw new HttpError(502, `${detail.operation}_unreachable`);
}

export async function readResponse(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text.trim()) return null;
  try { return JSON.parse(text); } catch { return { raw: text.slice(0, 500) }; }
}

export function discourseError(response: Response, code: string, detail: unknown): HttpError {
  const retryAfter = response.headers.get("retry-after");
  return new HttpError(response.status, code, detail, retryAfter ? { "Retry-After": retryAfter } : undefined);
}

export async function fetchTopicPostIds(env: Env, topicId: number): Promise<number[]> {
  const response = await discourseFetch(env, `${baseUrl(env)}/t/${topicId}.json`, {}, { operation: "topic_post_stream_lookup", topic_id: topicId });
  const data = await readResponse(response);
  if (!response.ok) throw discourseError(response, "topic_post_stream_lookup_failed", data);
  if (!isRecord(data) || !isRecord(data.post_stream) || !Array.isArray(data.post_stream.stream)) throw new HttpError(502, "invalid_topic_stream", "Discourse returned no post stream.");
  return data.post_stream.stream.filter((id): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0);
}

export async function fetchTopicPage(env: Env, topicId: number, page: number): Promise<Map<number, SourcePost>> {
  // /t/{id}/posts.json ignores the page param (always returns the first page);
  // the main topic endpoint /t/{id}.json?page=N paginates, but Discourse numbers
  // pages from 1 (page N returns posts (N-1)*20+1 .. N*20; page 0 aliases page 1),
  // so add 1 to the 0-based chunk index.
  const response = await discourseFetch(env, `${baseUrl(env)}/t/${topicId}.json?page=${page + 1}&include_raw=true`, {}, { operation: "topic_posts_lookup", topic_id: topicId, page: page + 1 });
  const data = await readResponse(response);
  if (!response.ok) throw discourseError(response, "topic_posts_lookup_failed", data);
  const result = new Map<number, SourcePost>();
  const posts = isRecord(data) && isRecord(data.post_stream) && Array.isArray(data.post_stream.posts) ? data.post_stream.posts : [];
  for (const item of posts) {
    const post = parseSourcePost(item, false);
    if (post) result.set(post.id, post);
  }
  return result;
}

export type SearchHit = { topicId: number; title: string; blurb: string; username?: string; postNumber?: number };

// /search.json is read-only and rides the same credential rotation and failover
// as the other GETs. Discourse may return HTTP 200 with only
// grouped_search_result.error (for example, a query that is too short), so
// missing topics/posts arrays are a definitive empty result rather than a
// retryable transport failure. Post-matched hits come first (deduplicated per
// topic, in result order) and keep the matching post's author and floor so the
// synthesis step can tell whose words a hit actually contains; topics that
// matched without an accompanying post entry fill the remaining slots after
// them instead of being dropped. Blurbs carry Discourse <em> highlight markup
// which is stripped here.
export async function fetchSearch(env: Env, query: string, maxResults: number): Promise<SearchHit[]> {
  const response = await discourseFetch(env, `${baseUrl(env)}/search.json?q=${encodeURIComponent(query)}&include_blurbs=true`, {}, { operation: "search_lookup" });
  const data = await readResponse(response);
  if (!response.ok) throw discourseError(response, "search_lookup_failed", data);
  if (!isRecord(data)) throw new HttpError(502, "invalid_search_response", "Discourse returned a non-object search response.");
  if (typeof data.raw === "string" && !("topics" in data) && !("posts" in data) && !("grouped_search_result" in data)) {
    throw new HttpError(502, "invalid_search_response", "Discourse returned a non-JSON search response.");
  }
  const topics = Array.isArray(data.topics) ? data.topics : [];
  const posts = Array.isArray(data.posts) ? data.posts : [];
  const titles = new Map<number, string>();
  for (const topic of topics) {
    if (isRecord(topic) && typeof topic.id === "number" && typeof topic.title === "string") titles.set(topic.id, topic.title);
  }
  const hits: SearchHit[] = [];
  const seen = new Set<number>();
  for (const post of posts) {
    if (hits.length >= maxResults) break;
    if (!isRecord(post) || !post.topic_id || typeof post.topic_id !== "number" || seen.has(post.topic_id)) continue;
    const title = titles.get(post.topic_id);
    if (title === undefined) continue;
    seen.add(post.topic_id);
    hits.push({
      topicId: post.topic_id, title,
      blurb: typeof post.blurb === "string" ? stripHighlightMarkup(post.blurb) : "",
      ...(typeof post.username === "string" && post.username ? { username: post.username } : {}),
      ...(typeof post.post_number === "number" && post.post_number > 0 ? { postNumber: post.post_number } : {}),
    });
  }
  for (const [topicId, title] of titles) {
    if (hits.length >= maxResults) break;
    if (seen.has(topicId)) continue;
    seen.add(topicId);
    hits.push({ topicId, title, blurb: "" });
  }
  return hits;
}

function stripHighlightMarkup(value: string): string {
  return value.replace(/<\/?[A-Za-z][^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

function discourseTimeoutMs(env: Env): number {
  const value = env.BOT_DISCOURSE_TIMEOUT_MS?.trim();
  return value && /^[1-9]\d*$/.test(value) ? Number(value) : 20000;
}

export async function fetchSourcePost(env: Env, postId: number): Promise<SourcePost> {
  const response = await discourseFetch(env, `${baseUrl(env)}/posts/${postId}.json?include_raw=true`, {}, { operation: "source_post_lookup", post_id: postId });
  const data = await readResponse(response);
  if (!response.ok) throw discourseError(response, "source_post_lookup_failed", data);
  const post = parseSourcePost(data, true);
  if (!post) throw new HttpError(502, "invalid_source_post_response", "Discourse returned an invalid source post.");
  return post;
}

export async function createReply(env: Env, topicId: number, raw: string, replyToPostNumber: number): Promise<Response> {
  return discourseFetch(env, `${baseUrl(env)}/posts.json`, {
    method: "POST",
    body: JSON.stringify({ topic_id: topicId, raw, reply_to_post_number: replyToPostNumber }),
  }, { operation: "reply_create", topic_id: topicId });
}

// Generated images are uploaded with the primary write credential before the
// reply is composed, so the reply embeds a first-party upload:// reference
// instead of hotlinking an external image URL.
export async function uploadImage(env: Env, bytes: Uint8Array, mime: string, filename: string): Promise<string> {
  const form = new FormData();
  form.append("type", "composer");
  form.append("files[]", new Blob([bytes], { type: mime }), filename);
  const response = await discourseFetch(env, `${baseUrl(env)}/uploads.json`, { method: "POST", body: form }, { operation: "image_upload" });
  const data = await readResponse(response);
  if (!response.ok) throw discourseError(response, "image_upload_failed", data);
  const shortUrl = isRecord(data) && typeof data.short_url === "string" ? data.short_url : "";
  if (!isValidUploadShortUrl(shortUrl)) throw new HttpError(502, "image_upload_failed", "Discourse returned no valid upload short_url.");
  return shortUrl;
}

function parseSourcePost(value: unknown, requireRaw: boolean): SourcePost | null {
  if (!isRecord(value) || typeof value.id !== "number" || typeof value.topic_id !== "number" || typeof value.post_number !== "number" || typeof value.user_id !== "number" || typeof value.username !== "string") return null;
  const raw = typeof value.raw === "string" ? value.raw : "";
  if (requireRaw && !raw) return null;
  return { id: value.id, topic_id: value.topic_id, post_number: value.post_number, user_id: value.user_id, username: value.username, raw, yours: value.yours === true, ...(typeof value.version === "number" ? { version: value.version } : {}) };
}

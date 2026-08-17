import { buildImageReplyText, buildReplyText, buildSearchReplyText, errorResponse, HttpError, isOwnPost, isRecord, isValidUploadShortUrl, json, logEvent, matchesTrigger, MAX_SEARCH_REFS, parseBackoffMinutes, parseCooldownSeconds, parseMemoryUpdates, sanitizeSearchRefTitle, type Env, type MemoryUpdate, type PollCursor, type SearchTopicRef } from "./core.ts";
import { createReply, discourseError, fetchSourcePost, readResponse } from "./discourse.ts";
import { applyForgetOperations } from "./memory.ts";

type IdempotencyRecord = { status: "pending" | "unknown" | "succeeded" | "resolved"; topic_id: number; attempted_at: string; attempted_hour: string; post_id?: number | null; detail?: unknown };
type RateRecord = { hour: string; count: number };
type BackoffRecord = { failures: number; until: number; generation: number };
// How many non-deferred leases this candidate has burned on the current source
// revision. Bound to the raw hash so an edited source starts counting afresh.
type AttemptRecord = { count: number; sourceRawHash: string };
type LeaseRecord = { token: string; topicId: number; sourcePostId: number; sourcePostNumber: number; sourceUserId: number; sourceRawHash: string; sourceVersion?: number; triggerWord: string; aiMarker: string; expiresAt: number };
type CandidateRequest = { topicId: number; sourcePostId: number; sourcePostNumber: number; sourceUserId: number; sourceRawHash: string; sourceVersion?: number; triggerWord: string; aiMarker: string; idempotencyKey: string; maxRepliesPerHour: number; maxAiAttemptsPerHour: number; deferred?: boolean; image?: boolean; maxImagesPerHour?: number; maxImagesPerDay?: number; search?: boolean; maxSearchesPerHour?: number; maxSearchesPerDay?: number };
type ExecuteRequest = CandidateRequest & { leaseToken: string; raw: string; replyToPostNumber: number; topicCooldownSeconds: number; forgetOperations: MemoryUpdate[]; imageShortUrl: string | null; searchRefs: SearchTopicRef[] | null };

const LEASE_MS = 5 * 60 * 1000;

export class ReplyCoordinator {
  private queue: Promise<void> = Promise.resolve();
  private readonly state: DurableObjectState;
  private readonly env: Env;
  constructor(state: DurableObjectState, env: Env) { this.state = state; this.env = env; }

  async fetch(request: Request): Promise<Response> {
    let release!: () => void;
    const previous = this.queue;
    this.queue = new Promise((resolve) => { release = resolve; });
    await previous;
    try { return await this.handle(request); }
    catch (error) { return errorResponse(error); }
    finally { release(); }
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/prepare-candidate") return json({ ok: true, ...(await this.prepare(await candidateBody(request))) });
    if (request.method === "POST" && url.pathname === "/consume-image-budget") return this.consumeToolBudgetRoute(await objectBody(request), "image");
    if (request.method === "POST" && url.pathname === "/consume-search-budget") return this.consumeToolBudgetRoute(await objectBody(request), "search");
    if (request.method === "POST" && url.pathname === "/resolve-candidate") return this.resolveCandidate(await resolveBody(request));
    if (request.method === "POST" && url.pathname === "/fail-candidate") return this.failCandidate(await failBody(request));
    if (request.method === "POST" && url.pathname === "/release-candidate") return this.releaseCandidate(await tokenBody(request));
    if (request.method === "POST" && url.pathname === "/execute") return this.execute(await executeBody(request));
    if (request.method === "GET" && url.pathname === "/cursor") return this.getCursor(positiveQuery(url, "topic_id"));
    if (request.method === "PUT" && url.pathname === "/cursor") return this.putCursor(await objectBody(request));
    if (request.method === "PUT" && url.pathname === "/cursor-migration") return this.putMigration(await objectBody(request));
    if (request.method === "GET" && url.pathname === "/backoff") return this.getBackoff(positiveQuery(url, "topic_id"));
    if (request.method === "POST" && url.pathname === "/backoff/fail") return this.failBackoff(await objectBody(request));
    if (request.method === "POST" && url.pathname === "/backoff/reset") return this.resetBackoff(await objectBody(request));
    return json({ ok: false, error: "not_found" }, 404);
  }

  private async prepare(payload: CandidateRequest): Promise<{ ai_attempts?: number; lease_token: string; lease_expires_at: number }> {
    await this.checkSendAdmission(payload);
    const key = leaseKey(payload.idempotencyKey);
    const existing = await this.state.storage.get<LeaseRecord>(key);
    if (existing && existing.expiresAt > Date.now()) throw new HttpError(409, "candidate_in_progress", { expires_at: existing.expiresAt });
    const now = new Date();
    // A deferred prepare re-sends a stored draft and performs no AI call, so it
    // must neither check nor consume the hourly AI-attempt budget — and it never
    // counts as a candidate attempt either.
    let attempt: { hour: string; count: number } | null = null;
    let imageAttempt: { hour: string; hourCount: number; day: string; dayCount: number } | null = null;
    let searchAttempt: { hour: string; hourCount: number; day: string; dayCount: number } | null = null;
    let candidateAttempt: AttemptRecord | null = null;
    if (!payload.deferred) {
      if (payload.image === true) {
        imageAttempt = await this.consumeBudget("image", payload.maxImagesPerHour ?? 0, payload.maxImagesPerDay ?? 0);
      } else if (payload.search === true) {
        searchAttempt = await this.consumeBudget("search", payload.maxSearchesPerHour ?? 0, payload.maxSearchesPerDay ?? 0);
      } else {
        const hour = hourKey(now);
        const current = await this.state.storage.get<RateRecord>(aiRateKey(hour)) ?? { hour, count: 0 };
        if (current.count >= payload.maxAiAttemptsPerHour) throw new HttpError(429, "ai_attempt_rate_limited", "Hourly AI attempt limit reached.", { "Retry-After": String(secondsUntilNextHour(now)) });
        attempt = { hour, count: current.count + 1 };
      }
      // Counted only after every admission and budget gate has passed, so a 429
      // (cooldown, hourly caps) never burns a candidate attempt. An edited
      // source (different raw hash) restarts the count.
      const priorAttempts = await this.state.storage.get<AttemptRecord>(attemptsKey(payload.idempotencyKey));
      candidateAttempt = { count: priorAttempts && priorAttempts.sourceRawHash === payload.sourceRawHash ? priorAttempts.count + 1 : 1, sourceRawHash: payload.sourceRawHash };
    }
    const token = crypto.randomUUID();
    const lease: LeaseRecord = { token, topicId: payload.topicId, sourcePostId: payload.sourcePostId, sourcePostNumber: payload.sourcePostNumber, sourceUserId: payload.sourceUserId, sourceRawHash: payload.sourceRawHash, ...(payload.sourceVersion === undefined ? {} : { sourceVersion: payload.sourceVersion }), triggerWord: payload.triggerWord, aiMarker: payload.aiMarker, expiresAt: Date.now() + LEASE_MS };
    await this.state.storage.transaction(async (txn) => {
      await txn.put(key, lease);
      if (attempt) await txn.put(aiRateKey(attempt.hour), attempt satisfies RateRecord);
      if (imageAttempt) {
        await txn.put(imageRateKey(imageAttempt.hour), { hour: imageAttempt.hour, count: imageAttempt.hourCount } satisfies RateRecord);
        await txn.put(imageDayRateKey(imageAttempt.day), { hour: imageAttempt.day, count: imageAttempt.dayCount } satisfies RateRecord);
      }
      if (searchAttempt) {
        await txn.put(searchRateKey(searchAttempt.hour), { hour: searchAttempt.hour, count: searchAttempt.hourCount } satisfies RateRecord);
        await txn.put(searchDayRateKey(searchAttempt.day), { hour: searchAttempt.day, count: searchAttempt.dayCount } satisfies RateRecord);
      }
      if (candidateAttempt) await txn.put(attemptsKey(payload.idempotencyKey), candidateAttempt);
    });
    if (candidateAttempt) logEvent("candidate_attempt_started", { source_post_id: payload.sourcePostId, attempt: candidateAttempt.count });
    return { ...(attempt ? { ai_attempts: attempt.count } : {}), lease_token: token, lease_expires_at: lease.expiresAt };
  }

  // Reports a failed expensive attempt (AI, search pipeline, image generation)
  // for a leased candidate. While attempts remain the lease is released so the
  // usual backoff retry applies; once the candidate has burned
  // maxCandidateAttempts leases on this source revision, the lease is kept and
  // the caller posts a deterministic failure notice through the normal execute
  // path instead of retrying forever.
  private async failCandidate(payload: CandidateRequest & { leaseToken: string; maxCandidateAttempts: number }): Promise<Response> {
    await this.requireLease(payload);
    const record = await this.state.storage.get<AttemptRecord>(attemptsKey(payload.idempotencyKey));
    const attempts = record && record.sourceRawHash === payload.sourceRawHash ? record.count : 0;
    if (attempts >= payload.maxCandidateAttempts) return json({ ok: true, exhausted: true, attempts });
    await this.state.storage.delete(leaseKey(payload.idempotencyKey));
    return json({ ok: true, exhausted: false, attempts });
  }

  // Atomically checks and reserves one image/search budget attempt. Throws a
  // 429 with Retry-After when either limit is reached; the ?? 0 fail-closed
  // semantics come from the callers.
  private async consumeBudget(kind: "image" | "search", maxHour: number, maxDay: number): Promise<{ hour: string; hourCount: number; day: string; dayCount: number }> {
    const now = new Date();
    const hour = hourKey(now);
    const day = dayKey(now);
    const code = kind === "image" ? "image_rate_limited" : "search_rate_limited";
    const label = kind === "image" ? "Image" : "Search";
    const hourCurrent = await this.state.storage.get<RateRecord>((kind === "image" ? imageRateKey : searchRateKey)(hour)) ?? { hour, count: 0 };
    const dayCurrent = await this.state.storage.get<RateRecord>((kind === "image" ? imageDayRateKey : searchDayRateKey)(day)) ?? { hour: day, count: 0 };
    if (dayCurrent.count >= maxDay) throw new HttpError(429, code, `${label} daily limit reached.`, { "Retry-After": String(secondsUntilNextDay(now)) });
    if (hourCurrent.count >= maxHour) throw new HttpError(429, code, `${label} hourly limit reached.`, { "Retry-After": String(secondsUntilNextHour(now)) });
    return { hour, hourCount: hourCurrent.count + 1, day, dayCount: dayCurrent.count + 1 };
  }

  // A conversational tool call decides to use an image/search only after the
  // first LLM reply, long after prepare admitted the candidate against the AI
  // budget. This route consumes the tool's own budget at decision time; a 429
  // degrades the reply textually instead of generating anything.
  private async consumeToolBudgetRoute(body: Record<string, unknown>, kind: "image" | "search"): Promise<Response> {
    const maxHour = kind === "image" ? positive(body.maxImagesPerHour, "maxImagesPerHour") : positive(body.maxSearchesPerHour, "maxSearchesPerHour");
    const maxDay = kind === "image" ? positive(body.maxImagesPerDay, "maxImagesPerDay") : positive(body.maxSearchesPerDay, "maxSearchesPerDay");
    const attempt = await this.consumeBudget(kind, maxHour, maxDay);
    await this.state.storage.transaction(async (txn) => {
      await txn.put((kind === "image" ? imageRateKey : searchRateKey)(attempt.hour), { hour: attempt.hour, count: attempt.hourCount } satisfies RateRecord);
      await txn.put((kind === "image" ? imageDayRateKey : searchDayRateKey)(attempt.day), { hour: attempt.day, count: attempt.dayCount } satisfies RateRecord);
    });
    return json({ ok: true });
  }

  private async checkSendAdmission(payload: Pick<CandidateRequest, "topicId" | "idempotencyKey" | "maxRepliesPerHour">): Promise<void> {
    const existing = await this.state.storage.get<IdempotencyRecord>(replyKey(payload.idempotencyKey));
    if (existing) throw new HttpError(409, existing.status === "unknown" ? "reply_outcome_unknown" : "duplicate_reply", existing);
    const now = new Date();
    // A cooldown of 0 disables topic cooldown (testing mode); a stored cooldown
    // record is ignored so testing is not stuck on a stale cooldown timestamp.
    if (parseCooldownSeconds(this.env.BOT_TOPIC_COOLDOWN_SECONDS) > 0) {
      const cooldown = await this.state.storage.get<number>(cooldownKey(payload.topicId));
      if (cooldown && cooldown > now.getTime()) throw new HttpError(429, "topic_cooldown", "Topic is in cooldown.", { "Retry-After": String(Math.ceil((cooldown - now.getTime()) / 1000)) });
    }
    const rate = await currentRate(this.state.storage, now);
    if (rate.count >= payload.maxRepliesPerHour) throw new HttpError(429, "hourly_rate_limited", "Hourly reply limit reached.", { "Retry-After": String(secondsUntilNextHour(now)) });
  }

  private async requireLease(payload: CandidateRequest & { leaseToken: string }): Promise<LeaseRecord> {
    const lease = await this.state.storage.get<LeaseRecord>(leaseKey(payload.idempotencyKey));
    if (!lease || lease.token !== payload.leaseToken) throw new HttpError(409, "invalid_or_expired_lease");
    if (lease.expiresAt <= Date.now()) { await this.state.storage.delete(leaseKey(payload.idempotencyKey)); throw new HttpError(409, "invalid_or_expired_lease"); }
    if (lease.topicId !== payload.topicId || lease.sourcePostId !== payload.sourcePostId || lease.sourcePostNumber !== payload.sourcePostNumber || lease.sourceUserId !== payload.sourceUserId || lease.sourceRawHash !== payload.sourceRawHash || lease.sourceVersion !== payload.sourceVersion || lease.triggerWord !== payload.triggerWord || lease.aiMarker !== payload.aiMarker) throw new HttpError(409, "lease_source_mismatch");
    return lease;
  }

  private async releaseCandidate(payload: { idempotencyKey: string; leaseToken: string }): Promise<Response> {
    const lease = await this.state.storage.get<LeaseRecord>(leaseKey(payload.idempotencyKey));
    if (lease?.token === payload.leaseToken) await this.state.storage.delete(leaseKey(payload.idempotencyKey));
    return json({ ok: true });
  }

  private async resolveCandidate(payload: CandidateRequest & { leaseToken: string; reason: string }): Promise<Response> {
    await this.requireLease(payload);
    await this.markResolved(payload, payload.reason);
    return json({ ok: true, outcome: payload.reason });
  }

  private async execute(payload: ExecuteRequest): Promise<Response> {
    await this.requireLease(payload);
    await this.checkSendAdmission(payload);

    let source;
    try { source = await fetchSourcePost(this.env, payload.sourcePostId); }
    catch (error) {
      if (error instanceof HttpError && error.status === 404) { await this.markResolved(payload, "source_deleted"); return json({ ok: true, outcome: "source_deleted" }); }
      await this.state.storage.delete(leaseKey(payload.idempotencyKey));
      throw error;
    }
    const hash = await sha256(source.raw);
    if (source.topic_id !== payload.topicId || source.post_number !== payload.sourcePostNumber || source.user_id !== payload.sourceUserId || isOwnPost(source.raw, payload.aiMarker) || !matchesTrigger(source.raw, payload.triggerWord) || hash !== payload.sourceRawHash || source.version !== payload.sourceVersion) {
      await this.markResolved(payload, "source_changed");
      return json({ ok: true, outcome: "source_changed" });
    }

    try { await applyForgetOperations(this.env, source.user_id, payload.forgetOperations); }
    catch (error) {
      await this.state.storage.delete(leaseKey(payload.idempotencyKey));
      throw new HttpError(502, "memory_forget_failed", error instanceof Error ? error.message : String(error));
    }

    const unsafe = unsafeReplyReason(payload.raw, payload.triggerWord);
    if (unsafe) { await this.markResolved(payload, `unsafe_reply:${unsafe}`); return json({ ok: true, outcome: "unsafe_reply" }); }
    // Generated-image markup still uses a pattern-checked upload:// short_url,
    // while search references use numeric topic IDs and sanitized titles. The
    // model-authored body may contain forum-rendered markup of its own.
    const wrapped = { signature: this.env.BOT_REPLY_SIGNATURE?.trim() ?? "", aiMarker: this.env.BOT_AI_MARKER?.trim() ?? "" };
    let raw = payload.raw;
    if (payload.imageShortUrl !== null) raw = buildReplyText(buildImageReplyText(payload.raw, payload.imageShortUrl), wrapped);
    else if (payload.searchRefs !== null) raw = buildReplyText(buildSearchReplyText(payload.raw, payload.searchRefs), wrapped);

    const now = new Date();
    const pending: IdempotencyRecord = { status: "pending", topic_id: payload.topicId, attempted_at: now.toISOString(), attempted_hour: hourKey(now) };
    await this.state.storage.put(replyKey(payload.idempotencyKey), pending);
    let response: Response;
    try { response = await createReply(this.env, payload.topicId, raw, payload.replyToPostNumber); }
    catch (error) {
      // The credential-cooldown guard fails fast before any bytes reach the
      // forum, so the outcome is not ambiguous: release for a later retry
      // (the 429 carries Retry-After) instead of burning the candidate as unknown.
      if (error instanceof HttpError && error.code === "discourse_credentials_cooling") {
        await this.state.storage.transaction(async (txn) => { await txn.delete(replyKey(payload.idempotencyKey)); await txn.delete(leaseKey(payload.idempotencyKey)); });
        throw error;
      }
      return this.markUnknown(payload.idempotencyKey, pending, error instanceof Error ? error.message : String(error));
    }
    let parsed: unknown;
    try { parsed = await readResponse(response); }
    catch (error) { return this.markUnknown(payload.idempotencyKey, pending, `Unreadable response: ${error instanceof Error ? error.message : String(error)}`); }
    if (!response.ok) {
      if (response.status >= 500) return this.markUnknown(payload.idempotencyKey, pending, parsed, response.status);
      if ([401, 403, 408, 409, 425, 429].includes(response.status)) {
        await this.state.storage.delete(replyKey(payload.idempotencyKey));
        await this.state.storage.delete(leaseKey(payload.idempotencyKey));
        throw discourseError(response, response.status === 429 ? "discourse_rate_limited" : "reply_retryable", parsed);
      }
      await this.state.storage.put(replyKey(payload.idempotencyKey), { ...pending, status: "resolved", detail: parsed } satisfies IdempotencyRecord);
      await this.state.storage.delete(leaseKey(payload.idempotencyKey));
      await this.state.storage.delete(attemptsKey(payload.idempotencyKey));
      return json({ ok: true, outcome: "permanent_forum_rejection", status: response.status });
    }
    const postId = isRecord(parsed) && typeof parsed.id === "number" ? parsed.id : null;
    try {
      await this.state.storage.transaction(async (txn) => {
        const rate = await currentRate(txn, now);
        await txn.put(replyKey(payload.idempotencyKey), { ...pending, status: "succeeded", post_id: postId } satisfies IdempotencyRecord);
        await txn.delete(leaseKey(payload.idempotencyKey));
        await txn.delete(attemptsKey(payload.idempotencyKey));
        await txn.put(cooldownKey(payload.topicId), now.getTime() + payload.topicCooldownSeconds * 1000);
        await txn.put(rateKey(rate.hour), { hour: rate.hour, count: rate.count + 1 } satisfies RateRecord);
      });
    } catch {
      await this.state.storage.put(replyKey(payload.idempotencyKey), { ...pending, status: "unknown", post_id: postId, detail: "bookkeeping_failed" }).catch(() => undefined);
      throw new HttpError(502, "reply_outcome_unknown", "Post may exist but bookkeeping failed.");
    }
    return json({ ok: true, outcome: "posted", post_id: postId });
  }

  // Terminal outcomes (definitive resolve, unknown, success, permanent forum
  // rejection) also drop the candidate-attempt record — the candidate is over.
  private async markResolved(payload: { idempotencyKey: string; topicId: number }, detail: unknown): Promise<void> {
    const now = new Date();
    await this.state.storage.transaction(async (txn) => {
      await txn.put(replyKey(payload.idempotencyKey), { status: "resolved", topic_id: payload.topicId, attempted_at: now.toISOString(), attempted_hour: hourKey(now), detail } satisfies IdempotencyRecord);
      await txn.delete(leaseKey(payload.idempotencyKey));
      await txn.delete(attemptsKey(payload.idempotencyKey));
    });
  }
  private async markUnknown(key: string, pending: IdempotencyRecord, detail: unknown, status = 502): Promise<never> {
    await this.state.storage.transaction(async (txn) => { await txn.put(replyKey(key), { ...pending, status: "unknown", detail } satisfies IdempotencyRecord); await txn.delete(leaseKey(key)); await txn.delete(attemptsKey(key)); });
    throw new HttpError(status, "reply_outcome_unknown", detail);
  }

  private async getCursor(topicId: number): Promise<Response> {
    const [cursor, migration] = await Promise.all([this.state.storage.get<PollCursor | number>(cursorKey(topicId)), this.state.storage.get<number>(migrationKey(topicId))]);
    return json({ ok: true, topic_id: topicId, cursor: cursor ?? null, migration_next_page: migration ?? 0 });
  }
  private async putCursor(body: Record<string, unknown>): Promise<Response> {
    const topicId = positive(body.topic_id, "topic_id");
    const cursor = parseCursor(body.cursor);
    const old = await this.state.storage.get<PollCursor | number>(cursorKey(topicId));
    if (typeof old !== "number" && old && compareCursor(cursor, old) <= 0) return json({ ok: true, cursor: old, updated: false });
    await this.state.storage.transaction(async (txn) => { await txn.put(cursorKey(topicId), cursor); await txn.delete(migrationKey(topicId)); });
    return json({ ok: true, cursor, updated: true });
  }
  private async putMigration(body: Record<string, unknown>): Promise<Response> {
    const topicId = positive(body.topic_id, "topic_id");
    const nextPage = nonnegative(body.next_page, "next_page");
    const old = await this.state.storage.get<number>(migrationKey(topicId)) ?? 0;
    if (nextPage > old) await this.state.storage.put(migrationKey(topicId), nextPage);
    return json({ ok: true, next_page: Math.max(old, nextPage) });
  }
  private async getBackoff(topicId: number): Promise<Response> {
    const state = await this.state.storage.get<BackoffRecord>(backoffKey(topicId));
    const schedule = parseBackoffMinutes(this.env.BOT_BACKOFF_MINUTES);
    // An all-zero schedule disables backoff gating entirely (testing mode). The
    // stored backoff record is left in place; the first successful poll resets it.
    const gatingDisabled = schedule.length > 0 && schedule.every((minutes) => minutes === 0);
    const active = !gatingDisabled && Boolean(state && state.until > Date.now());
    return json({ ok: true, active, failures: state?.failures ?? 0, until: active ? state!.until : 0, generation: state?.generation ?? 0 });
  }
  private async failBackoff(body: Record<string, unknown>): Promise<Response> {
    const topicId = positive(body.topic_id, "topic_id");
    const retryAfterSeconds = typeof body.retry_after_seconds === "number" && body.retry_after_seconds > 0 ? Math.ceil(body.retry_after_seconds) : null;
    const old = await this.state.storage.get<BackoffRecord>(backoffKey(topicId));
    const failures = Math.min((old?.failures ?? 0) + 1, 7);
    const generation = (old?.generation ?? 0) + 1;
    const schedule = parseBackoffMinutes(this.env.BOT_BACKOFF_MINUTES);
    const minutes = schedule[Math.min(failures, schedule.length) - 1];
    const until = Math.max(old?.until ?? 0, Date.now() + (retryAfterSeconds ?? minutes * 60) * 1000);
    await this.state.storage.put(backoffKey(topicId), { failures, until, generation } satisfies BackoffRecord);
    return json({ ok: true, failures, until, generation });
  }
  private async resetBackoff(body: Record<string, unknown>): Promise<Response> {
    const topicId = positive(body.topic_id, "topic_id");
    const expected = nonnegative(body.generation, "generation");
    const old = await this.state.storage.get<BackoffRecord>(backoffKey(topicId));
    if (old && old.generation !== expected) return json({ ok: true, reset: false, generation: old.generation });
    if (old) await this.state.storage.delete(backoffKey(topicId));
    return json({ ok: true, reset: true, generation: expected });
  }
}

export function unsafeReplyReason(raw: string, triggerWord: string): string | null {
  const text = raw.trim();
  if (!text || /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(text)) return "control_character";
  if (triggerWord && text.includes(triggerWord)) return "trigger_text";
  return null;
}

async function objectBody(request: Request): Promise<Record<string, unknown>> { const value: unknown = await request.json(); if (!isRecord(value)) throw new HttpError(400, "invalid_payload", "Expected object."); return value; }
async function candidateBody(request: Request): Promise<CandidateRequest> { const body = await objectBody(request); return candidateFields(body); }
async function executeBody(request: Request): Promise<ExecuteRequest> { const body = await objectBody(request); const candidate = candidateFields(body); if (typeof body.leaseToken !== "string" || !body.leaseToken || typeof body.raw !== "string" || !body.raw || typeof body.replyToPostNumber !== "number" || !Number.isInteger(body.replyToPostNumber) || body.replyToPostNumber <= 0) throw new HttpError(400, "invalid_internal_payload", "Invalid reply payload."); const imageShortUrl = uploadShortUrlField(body.imageShortUrl); const searchRefs = searchRefsField(body.searchRefs); if (imageShortUrl !== null && searchRefs !== null) throw new HttpError(400, "invalid_internal_payload", "A reply carries either an image or search references, not both."); return { ...candidate, leaseToken: body.leaseToken, raw: body.raw, replyToPostNumber: body.replyToPostNumber, topicCooldownSeconds: nonnegative(body.topicCooldownSeconds, "topicCooldownSeconds"), forgetOperations: forgetOperations(body.forget_operations), imageShortUrl, searchRefs }; }
async function resolveBody(request: Request): Promise<CandidateRequest & { leaseToken: string; reason: string }> { const body = await objectBody(request); const candidate = candidateFields(body); if (typeof body.leaseToken !== "string" || !body.leaseToken || typeof body.reason !== "string" || !/^[a-z_]{1,50}$/.test(body.reason)) throw new HttpError(400, "invalid_internal_payload"); return { ...candidate, leaseToken: body.leaseToken, reason: body.reason }; }
async function failBody(request: Request): Promise<CandidateRequest & { leaseToken: string; maxCandidateAttempts: number }> { const body = await objectBody(request); const candidate = candidateFields(body); if (typeof body.leaseToken !== "string" || !body.leaseToken) throw new HttpError(400, "invalid_internal_payload"); return { ...candidate, leaseToken: body.leaseToken, maxCandidateAttempts: positive(body.maxCandidateAttempts, "maxCandidateAttempts") }; }
async function tokenBody(request: Request): Promise<{ idempotencyKey: string; leaseToken: string }> { const body = await objectBody(request); if (typeof body.leaseToken !== "string" || !body.leaseToken) throw new HttpError(400, "invalid_internal_payload"); return { idempotencyKey: idempotency(body.idempotencyKey), leaseToken: body.leaseToken }; }
function candidateFields(body: Record<string, unknown>): CandidateRequest { if (body.image === true && body.search === true) throw new HttpError(400, "invalid_internal_payload", "A candidate is either an image or a search, not both."); return { topicId: positive(body.topicId, "topicId"), sourcePostId: positive(body.sourcePostId, "sourcePostId"), sourcePostNumber: positive(body.sourcePostNumber, "sourcePostNumber"), sourceUserId: positive(body.sourceUserId, "sourceUserId"), sourceRawHash: hash(body.sourceRawHash), ...(body.sourceVersion === undefined ? {} : { sourceVersion: nonnegative(body.sourceVersion, "sourceVersion") }), triggerWord: nonempty(body.triggerWord, "triggerWord"), aiMarker: markerField(body.aiMarker), idempotencyKey: idempotency(body.idempotencyKey), maxRepliesPerHour: positive(body.maxRepliesPerHour, "maxRepliesPerHour"), maxAiAttemptsPerHour: positive(body.maxAiAttemptsPerHour, "maxAiAttemptsPerHour"), ...(body.deferred === true ? { deferred: true } : {}), ...(body.image === true ? { image: true, maxImagesPerHour: positive(body.maxImagesPerHour, "maxImagesPerHour"), maxImagesPerDay: positive(body.maxImagesPerDay, "maxImagesPerDay") } : {}), ...(body.search === true ? { search: true, maxSearchesPerHour: positive(body.maxSearchesPerHour, "maxSearchesPerHour"), maxSearchesPerDay: positive(body.maxSearchesPerDay, "maxSearchesPerDay") } : {}) }; }
function forgetOperations(value: unknown): MemoryUpdate[] { let updates: MemoryUpdate[]; try { updates = parseMemoryUpdates(value); } catch { throw new HttpError(400, "invalid_internal_payload", "Invalid forget operations."); } if (updates.some((update) => update.operation === "upsert")) throw new HttpError(400, "invalid_internal_payload", "forget_operations accepts only delete or clear."); return updates; }
function uploadShortUrlField(value: unknown): string | null { if (value === undefined || value === null) return null; if (typeof value !== "string" || !isValidUploadShortUrl(value)) throw new HttpError(400, "invalid_internal_payload", "Invalid image short_url."); return value; }
// References arrive as raw JSON from the internal execute payload; every topic
// ID must be a positive integer and every title re-sanitized non-empty, so the
// composed links always point at a real numeric topic on the fixed base URL.
function searchRefsField(value: unknown): SearchTopicRef[] | null { if (value === undefined || value === null) return null; if (!Array.isArray(value)) throw new HttpError(400, "invalid_internal_payload", "Invalid search references."); const refs: SearchTopicRef[] = []; for (const item of value) { if (!isRecord(item)) throw new HttpError(400, "invalid_internal_payload", "Invalid search reference entry."); const title = typeof item.title === "string" ? sanitizeSearchRefTitle(item.title) : ""; if (!title) throw new HttpError(400, "invalid_internal_payload", "Invalid search reference title."); refs.push({ topicId: positive(item.topicId, "searchRefs.topicId"), title }); } if (refs.length > MAX_SEARCH_REFS) throw new HttpError(400, "invalid_internal_payload", "Too many search references."); return refs; }
function parseCursor(value: unknown): PollCursor { if (!isRecord(value) || value.version !== 2) throw new HttpError(400, "invalid_cursor"); return { version: 2, lastPostId: nonnegative(value.lastPostId, "lastPostId"), lastPostNumber: nonnegative(value.lastPostNumber, "lastPostNumber"), streamIndex: integer(value.streamIndex, "streamIndex") }; }
function compareCursor(a: PollCursor, b: PollCursor): number { return a.lastPostNumber - b.lastPostNumber || a.lastPostId - b.lastPostId; }
function integer(value: unknown, name: string): number { if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new HttpError(400, "invalid_internal_payload", `${name} must be an integer.`); return value; }
function nonnegative(value: unknown, name: string): number { const result = integer(value, name); if (result < 0) throw new HttpError(400, "invalid_internal_payload", `${name} must be nonnegative.`); return result; }
function positive(value: unknown, name: string): number { const result = integer(value, name); if (result <= 0) throw new HttpError(400, "invalid_internal_payload", `${name} must be positive.`); return result; }
function positiveQuery(url: URL, name: string): number { const value = url.searchParams.get(name); if (!value || !/^[1-9]\d*$/.test(value)) throw new HttpError(400, "invalid_query", `${name} must be positive.`); return Number(value); }
function nonempty(value: unknown, name: string): string { if (typeof value !== "string" || !value.trim()) throw new HttpError(400, "invalid_internal_payload", `${name} is required.`); return value; }
function markerField(value: unknown): string { if (value === undefined) return ""; if (typeof value !== "string") throw new HttpError(400, "invalid_internal_payload", "aiMarker must be a string."); return value.trim(); }
function hash(value: unknown): string { if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw new HttpError(400, "invalid_internal_payload", "Invalid source hash."); return value; }
function idempotency(value: unknown): string { if (typeof value !== "string" || !/^source-post:[1-9]\d*$/.test(value)) throw new HttpError(400, "invalid_idempotency_key", "Invalid source-post key."); return value; }
function replyKey(key: string): string { return `reply:${key}`; }
function leaseKey(key: string): string { return `lease:${key}`; }
function attemptsKey(key: string): string { return `attempts:${key}`; }
function cooldownKey(topicId: number): string { return `cooldown:topic:${topicId}`; }
function rateKey(hour: string): string { return `rate:${hour}`; }
function aiRateKey(hour: string): string { return `ai-rate:${hour}`; }
function imageRateKey(hour: string): string { return `img-rate:${hour}`; }
function imageDayRateKey(day: string): string { return `img-day-rate:${day}`; }
function searchRateKey(hour: string): string { return `search-rate:${hour}`; }
function searchDayRateKey(day: string): string { return `search-day-rate:${day}`; }
function cursorKey(topicId: number): string { return `poll:cursor:topic:${topicId}`; }
function migrationKey(topicId: number): string { return `poll:cursor-migration:topic:${topicId}`; }
function backoffKey(topicId: number): string { return `poll:backoff:topic:${topicId}`; }
function hourKey(date: Date): string { return date.toISOString().slice(0, 13).replace(/[-:T]/g, ""); }
function dayKey(date: Date): string { return date.toISOString().slice(0, 10); }
function secondsUntilNextHour(date: Date): number { const next = new Date(date); next.setUTCMinutes(60, 0, 0); return Math.max(1, Math.ceil((next.getTime() - date.getTime()) / 1000)); }
function secondsUntilNextDay(date: Date): number { const next = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1)); return Math.max(1, Math.ceil((next.getTime() - date.getTime()) / 1000)); }
async function currentRate(storage: Pick<DurableObjectStorage, "get"> | Pick<DurableObjectTransaction, "get">, now: Date): Promise<RateRecord> { const hour = hourKey(now); return await storage.get<RateRecord>(rateKey(hour)) ?? { hour, count: 0 }; }
async function sha256(value: string): Promise<string> { const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)); return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join(""); }

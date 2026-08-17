import { AiFormatError, AiRefusalError, buildImageReplyText, buildReplyText, buildSearchReplyText, characterCount, coordinatorStub, errorMessage, HttpError, isOwnPost, isRecord, isTimeoutError, loadConfig, logEvent, matchesTrigger, MAX_SEARCH_REFS, truncateChars, type BotConfig, type Env, type PollCursor, type PollResult, type SearchTopicRef, type SourcePost } from "./core.ts";
import { unsafeReplyReason } from "./coordinator.ts";
import { generateReply, loadAiConfig } from "./ai.ts";
import { fetchSourcePost, fetchTopicPage, fetchTopicPostIds, uploadImage } from "./discourse.ts";
import { generateImage, imageFilename, isDefinitiveImageFailure, loadImageConfig, normalizeImagePrompt, parseImageCommand, type ImageProviderConfig } from "./image.ts";
import { buildToolSearchQueries, collectSearchMaterials, parseSearchRequest, runForumSearch } from "./search.ts";
import { isSearchPromise, isToolLikeOutput, parseToolRequest, stripSearchPromise } from "./tools.ts";
import { deletePendingReply, loadConversationContext, loadPendingReply, saveConversationHistory, savePendingReply } from "./memory.ts";

const PAGE_SIZE = 20;
const MAX_SCAN = 50;
const MAX_CANDIDATES = 5;
// A lite deep search holds one candidate for tens of seconds of wall clock, so
// at most one search (command or conversational tool) runs per poll run; a
// second waits for the next Cron minute (the scan stops before a command post,
// and a tool call degrades to a busy reply). Conversational images are cheaper
// but still multi-second, so they get their own small per-poll cap.
const MAX_SEARCH_CANDIDATES_PER_POLL = 1;
const MAX_TOOL_IMAGES_PER_POLL = 2;
type ToolUsage = { searches: number; images: number };
const MAX_PAGE_READS = 3;
const MAX_RAW_FALLBACKS = 3;
// On a fresh topic, scan only the most recent posts instead of traversing the
// whole history (which matters for large threads like a long diary).
const INITIAL_SCAN_WINDOW = 30;
type PollContext = { pages: Map<number, Map<number, SourcePost>>; pageReads: number; rawFallbacks: number };
type CandidateOutcome = "posted" | "resolved" | "already_resolved" | "blocked" | "retry";
type CoordinatorState = { cursor: PollCursor | number | null; migrationNextPage: number; backoffGeneration: number };

export async function runPoll(env: Env): Promise<PollResult> {
  let config: BotConfig;
  try { config = loadConfig(env); } catch (error) { return { ok: false, error: errorMessage(error) }; }
  if (config.topicIds.length === 0) return { ok: true, skipped: "auto_reply_not_configured" };
  if (config.dryRun) return { ok: true, skipped: "dry_run" };
  try { loadAiConfig(env); } catch (error) { return { ok: false, skipped: "ai_not_configured", error: errorMessage(error) }; }
  if (!env.BOT_COORDINATOR || !env.BOT_MEMORY || !env.DISCOURSE_USER_API_KEY) return { ok: false, skipped: "missing_binding_or_secret" };

  const coordinator = coordinatorStub(env);
  const totals = { scanned: 0, candidates: 0, replied: 0 };
  const toolUsage: ToolUsage = { searches: 0, images: 0 };
  let allOk = true;
  let firstError: string | undefined;
  let skipped: string | undefined;
  let skippedSeen = false;
  for (const topicId of config.topicIds) {
    const result = await pollTopic(env, coordinator, config, topicId, toolUsage);
    totals.scanned += result.scanned ?? 0;
    totals.candidates += result.candidates ?? 0;
    totals.replied += result.replied ?? 0;
    if (!result.ok) { allOk = false; firstError ??= result.error; }
    if (!skippedSeen) { skipped = result.skipped; skippedSeen = true; }
    else if (skipped !== result.skipped) skipped = undefined;
  }
  return { ok: allOk, ...totals, ...(skipped ? { skipped } : {}), ...(firstError ? { error: firstError } : {}) };
}

async function pollTopic(env: Env, coordinator: DurableObjectStub, config: BotConfig, topicId: number, toolUsage: ToolUsage): Promise<PollResult> {
  const initial = await coordinatorState(coordinator, topicId);
  if (initial.backoffGeneration < 0) return { ok: true, skipped: "backoff" };
  const generation = initial.backoffGeneration;
  const io: PollContext = { pages: new Map(), pageReads: 0, rawFallbacks: 0 };
  let postIds: number[];
  try { postIds = await fetchTopicPostIds(env, topicId); }
  catch (error) { await recordFailure(coordinator, topicId, error); return { ok: false, error: errorMessage(error) }; }

  let cursor: PollCursor;
  try { cursor = await loadCursor(coordinator, env, topicId, postIds, io, initial); }
  catch (error) { await recordFailure(coordinator, topicId, error); return { ok: false, error: errorMessage(error) }; }
  // Recent-only topics resume from the stored cursor (a high-water mark) so an
  // unchanged recent window is not re-scanned and already-resolved trigger posts
  // are not re-prepared every poll; the start is clamped to the latest
  // INITIAL_SCAN_WINDOW posts so a far-behind cursor never traverses history.
  if (config.recentOnlyTopicIds.includes(topicId)) cursor = clampToRecentWindow(cursor, postIds.length);

  let scanned = 0, candidates = 0, replied = 0;
  let current = cursor;
  let stoppedForLimit = false;
  const end = Math.min(postIds.length, cursor.streamIndex + 1 + MAX_SCAN);
  for (let index = cursor.streamIndex + 1; index < end; index += 1) {
    const postId = postIds[index];
    let source: SourcePost;
    try { source = await resolvePost(env, topicId, postId, index, io); }
    catch (error) {
      if (!sameCursor(current, cursor)) await saveCursor(coordinator, topicId, current);
      await recordFailure(coordinator, topicId, error);
      return { ok: false, error: errorMessage(error), scanned, candidates, replied };
    }
    scanned += 1;
    // Own posts are identified by the AI marker appended to replies, not by
    // Discourse's `yours` flag (which would also skip the key owner's manual posts).
    if (isOwnPost(source.raw, config.aiMarker) || !matchesTrigger(source.raw, config.triggerWord!)) { current = cursorAt(source, index); continue; }
    const isSearchPost = parseSearchRequest(source.raw, config.triggerWord!, config.searchCommand) !== null;
    if (isSearchPost && toolUsage.searches >= MAX_SEARCH_CANDIDATES_PER_POLL) { stoppedForLimit = true; break; }
    if (candidates >= MAX_CANDIDATES) { stoppedForLimit = true; break; }
    candidates += 1;
    let outcome: CandidateOutcome;
    try { outcome = await handleCandidate(env, coordinator, config, source, toolUsage); }
    catch (error) {
      // handleCandidate can throw from a coordinator transport or response-parse
      // failure inside a definitive-resolution branch. Persist predecessor progress
      // and record backoff exactly like the resolvePost failure path, so a retry
      // does not rescan already-resolved predecessors.
      if (!sameCursor(current, cursor)) await saveCursor(coordinator, topicId, current);
      await recordFailure(coordinator, topicId, error);
      return { ok: false, error: errorMessage(error), scanned, candidates, replied };
    }
    if (outcome === "already_resolved") {
      // A recent-only topic may contain many old trigger posts. They still need
      // cursor advancement, but must not starve a newer candidate from the
      // per-poll work budget.
      candidates -= 1;
      current = cursorAt(source, index);
      continue;
    }
    if (outcome === "retry") {
      if (!sameCursor(current, cursor)) await saveCursor(coordinator, topicId, current);
      return { ok: false, error: "candidate_retry_required", scanned, candidates, replied };
    }
    if (outcome === "blocked") {
      if (!sameCursor(current, cursor)) await saveCursor(coordinator, topicId, current);
      return { ok: true, skipped: "candidate_blocked", scanned, candidates, replied };
    }
    current = cursorAt(source, index);
    if (outcome === "posted") replied += 1;
    if (isSearchPost && (outcome === "posted" || outcome === "resolved")) toolUsage.searches += 1;
  }
  if (!sameCursor(current, cursor)) await saveCursor(coordinator, topicId, current);
  if (!stoppedForLimit) await resetBackoff(coordinator, topicId, generation);
  return { ok: true, scanned, candidates, replied };
}

async function handleCandidate(env: Env, coordinator: DurableObjectStub, config: BotConfig, source: SourcePost, toolUsage: ToolUsage): Promise<CandidateOutcome> {
  const sourceRawHash = await sha256(source.raw);
  // A draft persisted by a previously failed forum POST lets this poll re-send
  // the same reply without another AI call; an edited source invalidates it.
  let draft: Awaited<ReturnType<typeof loadPendingReply>> = null;
  try { draft = await loadPendingReply(env, source.id); }
  catch (error) { logEvent("pending_reply_load_failed", { source_post_id: source.id, error: errorMessage(error) }); }
  if (draft && draft.sourceRawHash !== sourceRawHash) {
    await discardPendingReply(env, source.id);
    draft = null;
  }
  // An image command ("【bot】画：…") takes a dedicated path: generate, upload to
  // Discourse, then post a fixed caption plus coordinator-composed image markup.
  // When the image feature is unavailable or misconfigured the post falls back
  // to the ordinary chat path, so text replies are never taken down.
  const imageDescription = parseImageCommand(source.raw, config.triggerWord!, config.imageCommand);
  let imageProvider: ImageProviderConfig | null = null;
  if (imageDescription !== null) {
    try { imageProvider = loadImageConfig(env); }
    catch (error) { logEvent("image_config_invalid", { source_post_id: source.id, error: errorMessage(error) }); }
    if (imageProvider === null) logEvent("image_unavailable", { source_post_id: source.id });
  }
  const imagePlan = imageDescription !== null && imageProvider !== null ? { provider: imageProvider, prompt: imageDescription } : null;
  // A search command ("【bot】搜：…") takes a dedicated path: plan queries, search
  // the forum, read through the hits, and post a synthesized report plus
  // coordinator-composed topic links. Degradation happens inside the pipeline,
  // so a search post always resolves with something useful.
  const searchQuestion = imagePlan === null ? parseSearchRequest(source.raw, config.triggerWord!, config.searchCommand) : null;
  const searchPlan = searchQuestion !== null ? { question: searchQuestion } : null;
  const requestBase = { topicId: source.topic_id, sourcePostId: source.id, sourcePostNumber: source.post_number, sourceUserId: source.user_id, sourceRawHash, ...(source.version === undefined ? {} : { sourceVersion: source.version }), triggerWord: config.triggerWord!, aiMarker: config.aiMarker, idempotencyKey: `source-post:${source.id}`, maxRepliesPerHour: config.maxRepliesPerHour, maxAiAttemptsPerHour: config.maxAiAttemptsPerHour, ...(draft ? { deferred: true } : {}), ...(imagePlan ? { image: true, maxImagesPerHour: config.maxImagesPerHour, maxImagesPerDay: config.maxImagesPerDay } : {}), ...(searchPlan ? { search: true, maxSearchesPerHour: config.maxSearchesPerHour, maxSearchesPerDay: config.maxSearchesPerDay } : {}) };
  let admission: Response;
  try { admission = await coordinator.fetch("https://coordinator/prepare-candidate", postJson(requestBase)); }
  catch (error) { await recordFailure(coordinator, source.topic_id, error); logRetry(source.id, "prepare_transport"); return "retry"; }
  if (!admission.ok) {
    const code = await responseCode(admission);
    if (code === "duplicate_reply" || code === "reply_outcome_unknown") { await discardPendingReply(env, source.id); return "already_resolved"; }
    if (code === "candidate_in_progress") return "blocked";
    await recordFailure(coordinator, source.topic_id, admission);
    logRetry(source.id, `admission_${code ?? "unknown"}`);
    return "retry";
  }
  const admissionBody: unknown = await admission.json();
  const leaseToken = isRecord(admissionBody) && typeof admissionBody.lease_token === "string" ? admissionBody.lease_token : null;
  if (!leaseToken) { await recordFailure(coordinator, source.topic_id, new HttpError(502, "invalid_prepare_response")); logRetry(source.id, "invalid_prepare_response"); return "retry"; }

  let cleanReply: string | null = draft?.reply ?? null;
  let imageShortUrl: string | null = draft?.imageShortUrl ?? null;
  let searchRefs: SearchTopicRef[] | null = draft?.searchRefs ?? null;
  if (imagePlan !== null && imageShortUrl === null) {
    // Generation failures mirror the AI failure semantics: semantic provider or
    // upload rejections (non-429 4xx) resolve definitively as image_failed;
    // network, timeout, 429, and 5xx failures release the lease for backoff.
    try {
      const image = await generateImage(env, imagePlan.provider, normalizeImagePrompt(imagePlan.prompt));
      imageShortUrl = await uploadImage(env, image.bytes, image.mime, imageFilename(image.mime));
    } catch (error) {
      // A timeout or a semantic rejection posts a graceful notice instead of
      // resolving silently — the user asked for a picture and deserves an
      // answer even when the provider hangs or refuses.
      if (isTimeoutError(error) || isDefinitiveImageFailure(error)) {
        cleanReply = isTimeoutError(error) ? config.texts.imageTimeout : config.texts.imageFailed;
        logEvent("image_failed", { source_post_id: source.id, timeout: isTimeoutError(error), error: errorMessage(error) });
      } else {
        logEvent("image_failed", { source_post_id: source.id, error: errorMessage(error) });
        const notice = await failExpensiveAttempt(coordinator, config, requestBase, leaseToken, source, error, "image");
        if (notice === null) return "retry";
        cleanReply = notice;
      }
    }
    if (imageShortUrl !== null) cleanReply = config.imageCaption;
  }
  if (searchPlan !== null && searchRefs === null) {
    // Only an all-queries-failed search (network/429/5xx) is retryable; every
    // other failure already degraded inside the pipeline.
    try {
      const context = await loadConversationContext(env, source.user_id, config.contextRounds, config.contextCacheMinutes);
      const outcome = await runForumSearch(env, searchPlan.question, config, source, context);
      cleanReply = outcome.report;
      searchRefs = outcome.refs;
      if (outcome.degraded) logEvent("search_degraded", { source_post_id: source.id, reason: outcome.degraded.join(",") });
      // A tool request is not a final report. Protocol-invalid output degrades
      // to the deterministic fallback instead of being posted or dropped.
      if (isToolLikeOutput(cleanReply) || unsafeReplyReason(cleanReply, config.triggerWord!) !== null) {
        cleanReply = config.texts.searchFallback;
        logEvent("search_report_rejected", { source_post_id: source.id });
      }
    } catch (error) {
      if (isTimeoutError(error)) {
        cleanReply = config.texts.searchTimeout;
        logEvent("search_timeout", { source_post_id: source.id, error: errorMessage(error) });
      } else {
        logEvent("search_failed", { source_post_id: source.id, error: errorMessage(error) });
        const notice = await failExpensiveAttempt(coordinator, config, requestBase, leaseToken, source, error, "search");
        if (notice === null) return "retry";
        cleanReply = notice;
      }
    }
  }
  // The chat branch is a labeled block: an exhausted-attempts failure sets the
  // deterministic notice and breaks straight out to the shared compose/post
  // flow below instead of running generation or tools.
  chat: if (cleanReply === null) {
    let context;
    try { context = await loadConversationContext(env, source.user_id, config.contextRounds, config.contextCacheMinutes); }
    catch (error) {
      logEvent("conversation_context_failed", { source_post_id: source.id, error: errorMessage(error) });
      const notice = await failExpensiveAttempt(coordinator, config, requestBase, leaseToken, source, error, "reply");
      if (notice === null) return "retry";
      cleanReply = notice;
      break chat;
    }
    let generated;
    try { generated = await generateReply(env, config, source, context); }
    catch (error) {
      if (error instanceof AiRefusalError) {
        const response = await coordinator.fetch("https://coordinator/resolve-candidate", postJson({ ...requestBase, leaseToken, reason: "ai_refusal" }));
        if (response.ok) { await discardPendingReply(env, source.id); logEvent("ai_refused", { source_post_id: source.id, category: error.category ?? null }); return "resolved"; }
        await releaseLease(coordinator, requestBase.idempotencyKey, leaseToken);
        await recordFailure(coordinator, source.topic_id, error);
        return "retry";
      }
      if (error instanceof AiFormatError || error instanceof HttpError) {
        const status = error instanceof HttpError ? error.status : null;
        const detail = error instanceof HttpError && error.detail !== undefined ? JSON.stringify(error.detail).slice(0, 300) : null;
        logEvent("ai_failed", { source_post_id: source.id, error: errorMessage(error), ...(status ? { status } : {}), ...(detail ? { ai_detail: detail } : {}) });
      }
      const notice = await failExpensiveAttempt(coordinator, config, requestBase, leaseToken, source, error, "reply");
      if (notice === null) return "retry";
      cleanReply = notice;
      break chat;
    }
    cleanReply = generated.reply;
    // A narrated intent to search cannot execute a tool. Force one decision:
    // emit tool JSON or answer directly. A second unresolved promise is cut at
    // its first promise phrase instead of being posted.
    if (parseToolRequest(cleanReply) === null && isSearchPromise(cleanReply)) {
      const commit = await generateReply(env, config, source, context, null, { forceToolDecision: true });
      const commitTool = parseToolRequest(commit.reply);
      if (commitTool !== null) {
        cleanReply = commit.reply; // falls through to the tool dispatch below
      } else if (isSearchPromise(commit.reply)) {
        cleanReply = stripSearchPromise(commit.reply);
        logEvent("chat_search_promise_stripped", { source_post_id: source.id });
      } else {
        cleanReply = commit.reply;
      }
    }
    // Conversational tools: the model may answer with a one-line tool request
    // instead of plain text. Each tool consumes its own budget at decision time
    // (prepare already charged the AI attempt) and is capped per poll run; every
    // degradation path is a plain textual reply, never a raw JSON leak.
    const tool = parseToolRequest(cleanReply);
    if (tool === null && isToolLikeOutput(cleanReply)) {
      cleanReply = config.texts.replyFailed;
      logEvent("tool_request_rejected", { source_post_id: source.id });
    }
    if (tool !== null && imageShortUrl === null && searchRefs === null) {
      if (tool.tool === "image" && config.toolImageEnabled) {
        if (toolUsage.images >= MAX_TOOL_IMAGES_PER_POLL) {
          cleanReply = config.texts.toolImageBusy;
          logEvent("tool_image_busy", { source_post_id: source.id });
        } else {
          const budget = await coordinator.fetch("https://coordinator/consume-image-budget", postJson({ maxImagesPerHour: config.maxImagesPerHour, maxImagesPerDay: config.maxImagesPerDay }));
          if (!budget.ok) {
            cleanReply = config.texts.toolImageUnavailable;
            logEvent("tool_image_budget_denied", { source_post_id: source.id });
          } else {
            try {
              const provider = loadImageConfig(env);
              if (provider === null) {
                cleanReply = config.texts.toolImageUnavailable;
                logEvent("tool_image_unavailable", { source_post_id: source.id });
              } else {
                const image = await generateImage(env, provider, normalizeImagePrompt(tool.input));
                imageShortUrl = await uploadImage(env, image.bytes, image.mime, imageFilename(image.mime));
                toolUsage.images += 1;
                cleanReply = config.imageCaption;
                logEvent("tool_image_generated", { source_post_id: source.id });
              }
            } catch (error) {
              if (isTimeoutError(error)) {
                cleanReply = config.texts.imageTimeout;
                logEvent("tool_image_failed", { source_post_id: source.id, timeout: true, error: errorMessage(error) });
              } else if (isDefinitiveImageFailure(error)) {
                cleanReply = config.texts.toolImageUnavailable;
                logEvent("tool_image_failed", { source_post_id: source.id, error: errorMessage(error) });
              } else {
                logRetry(source.id, "tool_image");
                const notice = await failExpensiveAttempt(coordinator, config, requestBase, leaseToken, source, error, "image");
                if (notice === null) return "retry";
                cleanReply = notice;
              }
            }
          }
        }
      } else if (tool.tool === "search" && config.toolSearchEnabled) {
        if (toolUsage.searches >= MAX_SEARCH_CANDIDATES_PER_POLL) {
          cleanReply = config.texts.toolSearchBusy;
          logEvent("tool_search_busy", { source_post_id: source.id });
        } else {
          // Multi-round tool loop: each round atomically consumes one search
          // budget attempt, appends the materials, and lets the model either
          // answer or refine the query while rounds remain. The final answer
          // always comes from a tools-suppressed call, so the loop terminates
          // in plain text and model JSON can never leak. Worst-case wall
          // clock (toolSearchRounds LLM timeouts + forum GETs) stays inside
          // the 5-minute prepare lease. `rounds` lives outside the try so the
          // timeout handler can report how far the loop got.
          let rounds = 0;
          try {
            // Each round searches the keyword-first query chain for the
            // model's input, minus whatever this candidate already ran: a
            // refined input frequently keyword-strips back onto an earlier
            // query（"终末地是什么梗" → "终末地"）, and re-running it would
            // fetch identical results. A round left with nothing fresh exits
            // to the grounded answer without consuming search budget.
            const usedQueries = new Set<string>();
            let queries = freshSearchQueries(usedQueries, tool.input);
            let materials = "";
            const collectedRefs: SearchTopicRef[] = [];
            let answered = false;
            while (rounds < config.toolSearchRounds) {
              if (queries.length === 0) break; // every candidate query already ran
              const budget = await coordinator.fetch("https://coordinator/consume-search-budget", postJson({ maxSearchesPerHour: config.maxSearchesPerHour, maxSearchesPerDay: config.maxSearchesPerDay }));
              if (!budget.ok) {
                if (materials) break; // budget exhausted mid-loop: answer with what we have
                cleanReply = config.texts.toolSearchUnavailable;
                logEvent("tool_search_budget_denied", { source_post_id: source.id });
                answered = true;
                break;
              }
              const collected = await collectSearchMaterials(env, queries);
              // Queries a hit-saturated collect skipped are marked used too —
              // if they were skipped, enough material existed without them.
              for (const query of queries) usedQueries.add(query);
              rounds += 1;
              toolUsage.searches += rounds === 1 ? 1 : 0; // the per-poll cap counts candidates, not queries
              materials = materials ? `${materials}\n\n${collected.materials}` : collected.materials;
              for (const ref of collected.refs) if (!collectedRefs.some((existing) => existing.topicId === ref.topicId)) collectedRefs.push(ref);
              if (collected.refs.length === 0) break; // nothing new found: stop refining
              if (rounds >= config.toolSearchRounds) break; // no rounds left for another query
              // Answer now, or spend a remaining round on a better query?
              const next = await generateReply(env, config, source, context, materials, { toolRound: rounds, maxToolRounds: config.toolSearchRounds });
              const nextTool = parseToolRequest(next.reply);
              if (nextTool !== null && nextTool.tool === "search") {
                queries = freshSearchQueries(usedQueries, nextTool.input);
                continue;
              }
              if (nextTool !== null) {
                // A stray non-search tool request (e.g. image): accept it as the
                // reply text; the post-loop guard replaces any residual JSON.
                cleanReply = next.reply;
                answered = true;
                break;
              }
              // Plain text. A promise to keep searching without the tool JSON
              // ("换个关键词再搜一轮看看") is an unfulfillable claim — never post
              // it as the answer; force one tool decision (JSON or honest text).
              if (isSearchPromise(next.reply)) {
                const commit = await generateReply(env, config, source, context, materials, { toolRound: rounds, maxToolRounds: config.toolSearchRounds, forceToolDecision: true });
                const commitTool = parseToolRequest(commit.reply);
                if (commitTool !== null && commitTool.tool === "search") {
                  queries = freshSearchQueries(usedQueries, commitTool.input);
                  continue;
                }
                if (commitTool !== null) { cleanReply = commit.reply; answered = true; break; }
                if (isSearchPromise(commit.reply)) {
                  // Still promising instead of committing: leave the loop
                  // unanswered so the tools-suppressed grounded call answers
                  // honestly from the materials on hand.
                  answered = false;
                  break;
                }
                cleanReply = commit.reply;
                answered = true;
                break;
              }
              cleanReply = next.reply;
              answered = true;
              break;
            }
            if (!answered) {
              if (!materials) {
                cleanReply = config.texts.searchNoResults;
              } else {
                // Searches are spent: the only remaining step is writing the
                // report from the materials on hand. If the grounded call still
                // repeats a tool request, narrates another search, or trips the
                // protocol validator, force one retry that demands a direct
                // report; the post-loop guard degrades to the deterministic
                // fallback only if that retry fails too.
                const grounded = await generateReply(env, config, source, context, materials, { suppressTools: true });
                if (isToolLikeOutput(grounded.reply) || unsafeReplyReason(grounded.reply, config.triggerWord!) !== null || isSearchPromise(grounded.reply)) {
                  logEvent("tool_search_report_retried", { source_post_id: source.id });
                  const forced = await generateReply(env, config, source, context, materials, { suppressTools: true, forceReport: true });
                  cleanReply = forced.reply;
                } else {
                  cleanReply = grounded.reply;
                }
              }
            }
            if (isToolLikeOutput(cleanReply) || unsafeReplyReason(cleanReply, config.triggerWord!) !== null || isSearchPromise(cleanReply)) {
              cleanReply = collectedRefs.length > 0 ? config.texts.searchFallback : config.texts.searchNoResults;
              logEvent("tool_search_report_rejected", { source_post_id: source.id });
            }
            searchRefs = rounds > 0 ? collectedRefs.slice(0, MAX_SEARCH_REFS) : null;
            logEvent("tool_search_completed", { source_post_id: source.id, rounds, refs: searchRefs?.length ?? 0 });
          } catch (error) {
            if (isTimeoutError(error)) {
              cleanReply = config.texts.searchTimeout;
              searchRefs = null;
              logEvent("tool_search_timeout", { source_post_id: source.id, rounds, error: errorMessage(error) });
            } else {
              logEvent("tool_search_failed", { source_post_id: source.id, error: errorMessage(error) });
              const notice = await failExpensiveAttempt(coordinator, config, requestBase, leaseToken, source, error, "search");
              if (notice === null) return "retry";
              cleanReply = notice;
              searchRefs = null;
            }
          }
        }
      } else {
        cleanReply = config.texts.toolDisabled;
      }
    }
  }
  const bodyText = imageShortUrl !== null ? buildImageReplyText(cleanReply, imageShortUrl) : cleanReply;
  let raw = buildReplyText(bodyText, config);
  if (searchRefs !== null) {
    // Keep the composed report plus reference links inside the reply cap: drop
    // the least relevant reference first, then trim the report body.
    while (searchRefs.length > 0 && characterCount(raw) > config.maxReplyChars) {
      searchRefs = searchRefs.slice(0, -1);
      raw = buildReplyText(buildSearchReplyText(cleanReply, searchRefs), config);
    }
    if (characterCount(raw) > config.maxReplyChars) {
      const overhead = characterCount(raw) - characterCount(cleanReply);
      const room = config.maxReplyChars - overhead;
      cleanReply = room >= 3 ? truncateChars(cleanReply, room) : config.texts.searchLinksOnly;
      raw = buildReplyText(buildSearchReplyText(cleanReply, searchRefs), config);
    }
  }
  if (characterCount(raw) > config.maxReplyChars) {
    const response = await coordinator.fetch("https://coordinator/resolve-candidate", postJson({ ...requestBase, leaseToken, reason: "unsafe_reply" }));
    if (response.ok) return "resolved";
    await releaseLease(coordinator, requestBase.idempotencyKey, leaseToken);
    await recordFailure(coordinator, source.topic_id, response);
    logRetry(source.id, "unsafe_resolve_failed");
    return "retry";
  }
  if (!draft || (imageShortUrl !== null && draft.imageShortUrl !== imageShortUrl) || (searchRefs !== null && draft.searchRefs === null)) {
    // Persist before the forum POST: a retryable failure (e.g. Discourse 429)
    // re-sends this exact text on a later poll without another AI call. Image
    // drafts also keep the upload short_url and search drafts their topic
    // references, so a retry never regenerates either.
    try { await savePendingReply(env, source, sourceRawHash, cleanReply, imageShortUrl, searchRefs); }
    catch (error) { logEvent("pending_reply_save_failed", { source_post_id: source.id, error: errorMessage(error) }); }
  }

  let response: Response;
  // An image or search execute sends the validated reply body; the
  // coordinator composes and posts the markup or links itself.
  try { response = await coordinator.fetch("https://coordinator/execute", postJson({ ...requestBase, leaseToken, raw: imageShortUrl !== null || searchRefs !== null ? cleanReply : raw, replyToPostNumber: source.post_number, topicCooldownSeconds: config.topicCooldownSeconds, ...(imageShortUrl !== null ? { imageShortUrl } : {}), ...(searchRefs !== null ? { searchRefs } : {}) })); }
  catch (error) { await recordFailure(coordinator, source.topic_id, error); logRetry(source.id, "execute_transport"); return "retry"; }
  if (!response.ok) {
    const code = await responseCode(response);
    if (code === "duplicate_reply" || code === "reply_outcome_unknown") { await discardPendingReply(env, source.id); return "resolved"; }
    await recordFailure(coordinator, source.topic_id, response);
    logRetry(source.id, `execute_${code ?? "unknown"}`);
    return "retry";
  }
  const body: unknown = await response.json();
  const outcome = isRecord(body) && typeof body.outcome === "string" ? body.outcome : null;
  if (outcome !== "posted") { await discardPendingReply(env, source.id); return "resolved"; }
  await discardPendingReply(env, source.id);
  // Future context should know an image or search report was posted, without
  // embedding markup or links.
  try { await saveConversationHistory(env, source, imageShortUrl !== null ? `${cleanReply}\n（附一张生成的图片）` : searchRefs !== null ? `${cleanReply}\n（附一份论坛搜索报告）` : cleanReply); }
  catch (error) { logEvent("conversation_save_failed", { source_post_id: source.id, error: errorMessage(error) }); }
  logEvent("reply_succeeded", { source_post_id: source.id, topic_id: source.topic_id, ...(imageShortUrl !== null ? { image: true } : {}), ...(searchRefs !== null ? { search: true, refs: searchRefs.length } : {}) });
  return "posted";
}

async function coordinatorState(coordinator: DurableObjectStub, topicId: number): Promise<CoordinatorState> {
  const [cursorResponse, backoffResponse] = await Promise.all([coordinator.fetch(`https://coordinator/cursor?topic_id=${topicId}`), coordinator.fetch(`https://coordinator/backoff?topic_id=${topicId}`)]);
  if (!cursorResponse.ok || !backoffResponse.ok) throw new HttpError(502, "coordinator_state_read_failed");
  const cursorBody: unknown = await cursorResponse.json();
  const backoffBody: unknown = await backoffResponse.json();
  const active = isRecord(backoffBody) && backoffBody.active === true;
  return { cursor: isRecord(cursorBody) ? (cursorBody.cursor as PollCursor | number | null) : null, migrationNextPage: isRecord(cursorBody) && typeof cursorBody.migration_next_page === "number" ? cursorBody.migration_next_page : 0, backoffGeneration: active ? -1 : isRecord(backoffBody) && typeof backoffBody.generation === "number" ? backoffBody.generation : 0 };
}

// Cold start: a fresh topic must not traverse its whole history. Seed the cursor
// to scan only the most recent INITIAL_SCAN_WINDOW posts so the bot reacts to new
// activity immediately. Topics with at most INITIAL_SCAN_WINDOW posts start from
// the beginning as before.
async function coldStartCursor(env: Env, topicId: number, postIds: number[], io: PollContext): Promise<PollCursor> {
  const seedIndex = postIds.length - INITIAL_SCAN_WINDOW - 1;
  if (seedIndex <= 0) return { version: 2, lastPostId: 0, lastPostNumber: 0, streamIndex: -1 };
  let seed: SourcePost;
  try { seed = await resolvePost(env, topicId, postIds[seedIndex], seedIndex, io); }
  catch { return { version: 2, lastPostId: 0, lastPostNumber: 0, streamIndex: -1 }; }
  return { version: 2, lastPostId: seed.id, lastPostNumber: seed.post_number, streamIndex: seedIndex };
}

async function loadCursor(coordinator: DurableObjectStub, env: Env, topicId: number, postIds: number[], io: PollContext, state: CoordinatorState): Promise<PollCursor> {
  const value = state.cursor;
  if (value === null || value === undefined || value === 0) return coldStartCursor(env, topicId, postIds, io);
  if (isRecord(value) && value.version === 2 && typeof value.lastPostId === "number" && typeof value.lastPostNumber === "number" && typeof value.streamIndex === "number") {
    const found = postIds.indexOf(value.lastPostId);
    if (found >= 0) return { ...value as PollCursor, streamIndex: found };
    // The cursor post was deleted/compacted out of the stream. Find the greatest
    // surviving predecessor (post_number <= cursor.lastPostNumber) so the scan loop
    // resumes at the next surviving post. Without this, a middle-of-stream deletion
    // throws cursor_not_in_current_stream forever and never scans later posts.
    let searchFrom = Math.min(value.streamIndex, postIds.length - 1);
    for (let index = searchFrom; index >= 0; index -= 1) {
      const postId = postIds[index];
      if (postId === value.lastPostId) { return { ...value as PollCursor, streamIndex: index }; }
      let candidate: SourcePost;
      try { candidate = await resolvePost(env, topicId, postId, index, io); }
      catch {
        // Page/raw budget exhausted before a predecessor was found. Rather than
        // wedge forever, restart from the beginning so later posts are still
        // scanned; resolved predecessors are simply re-confirmed as non-candidates.
        return { version: 2, lastPostId: 0, lastPostNumber: 0, streamIndex: -1 };
      }
      if (candidate.post_number <= value.lastPostNumber) return { version: 2, lastPostId: candidate.id, lastPostNumber: candidate.post_number, streamIndex: index };
    }
    return { version: 2, lastPostId: 0, lastPostNumber: 0, streamIndex: -1 };
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new HttpError(502, "invalid_legacy_cursor");
  let nextPage = state.migrationNextPage;
  const totalPages = Math.ceil(postIds.length / PAGE_SIZE);
  while (nextPage < totalPages && io.pageReads < MAX_PAGE_READS) {
    const posts = await pageFor(env, topicId, nextPage, io);
    for (const post of posts.values()) if (post.post_number === value) {
      const streamIndex = postIds.indexOf(post.id);
      if (streamIndex < 0) throw new HttpError(502, "legacy_cursor_not_in_stream");
      const migrated = cursorAt(post, streamIndex);
      await saveCursor(coordinator, topicId, migrated);
      return migrated;
    }
    nextPage += 1;
  }
  if (nextPage < totalPages) { await saveMigration(coordinator, topicId, nextPage); throw new HttpError(503, "legacy_cursor_search_pending"); }
  throw new HttpError(502, "legacy_cursor_not_found");
}

async function resolvePost(env: Env, topicId: number, postId: number, streamIndex: number, io: PollContext): Promise<SourcePost> {
  const page = Math.floor(streamIndex / PAGE_SIZE);
  const posts = await pageFor(env, topicId, page, io);
  const pagePost = posts.get(postId);
  if (pagePost?.raw) return pagePost;
  if (io.rawFallbacks >= MAX_RAW_FALLBACKS) throw new HttpError(502, "post_fallback_budget_exhausted");
  io.rawFallbacks += 1;
  const post = await fetchSourcePost(env, postId);
  if (post.topic_id !== topicId || !post.raw) throw new HttpError(502, "invalid_stream_post");
  return post;
}
async function pageFor(env: Env, topicId: number, page: number, io: PollContext): Promise<Map<number, SourcePost>> { const cached = io.pages.get(page); if (cached) return cached; if (io.pageReads >= MAX_PAGE_READS) throw new HttpError(502, "page_read_budget_exhausted"); io.pageReads += 1; const posts = await fetchTopicPage(env, topicId, page); io.pages.set(page, posts); return posts; }
async function recordFailure(coordinator: DurableObjectStub, topicId: number, error: unknown): Promise<void> {
  const header = retryAfterHeader(error);
  const retryAfter = header === null ? undefined : parseRetryAfter(header);
  await coordinator.fetch("https://coordinator/backoff/fail", postJson({ topic_id: topicId, ...(retryAfter ? { retry_after_seconds: retryAfter } : {}) }));
}
function retryAfterHeader(error: unknown): string | null {
  if (error instanceof HttpError && error.headers) { const value = new Headers(error.headers).get("Retry-After"); return value === null ? null : value; }
  if (error instanceof Response) { const value = error.headers.get("Retry-After"); return value === null ? null : value; }
  return null;
}
// Retry-After may be either delta-seconds or an HTTP-date (RFC 7231). Number()
// yields NaN for an HTTP-date, which previously dropped the server-requested
// delay and fell back to the short first-failure backoff.
function parseRetryAfter(value: string): number | undefined {
  const trimmed = value.trim();
  if (/^[0-9]+$/.test(trimmed)) { const seconds = Number(trimmed); return seconds > 0 ? seconds : undefined; }
  const parsed = Date.parse(trimmed);
  if (!Number.isNaN(parsed)) { const seconds = Math.ceil((parsed - Date.now()) / 1000); return seconds > 0 ? seconds : undefined; }
  return undefined;
}
async function resetBackoff(coordinator: DurableObjectStub, topicId: number, generation: number): Promise<void> { await coordinator.fetch("https://coordinator/backoff/reset", postJson({ topic_id: topicId, generation })); }
async function saveCursor(coordinator: DurableObjectStub, topicId: number, cursor: PollCursor): Promise<void> { const response = await coordinator.fetch("https://coordinator/cursor", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ topic_id: topicId, cursor }) }); if (!response.ok) throw new HttpError(502, "cursor_write_failed"); }
async function saveMigration(coordinator: DurableObjectStub, topicId: number, nextPage: number): Promise<void> { const response = await coordinator.fetch("https://coordinator/cursor-migration", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ topic_id: topicId, next_page: nextPage }) }); if (!response.ok) throw new HttpError(502, "migration_write_failed"); }
async function releaseLease(coordinator: DurableObjectStub, idempotencyKey: string, leaseToken: string): Promise<void> { await coordinator.fetch("https://coordinator/release-candidate", postJson({ idempotencyKey, leaseToken })); }
// A retryable failure of expensive processing (AI, search pipeline, image
// generation, D1 context) normally releases the lease for a backoff retry —
// but only BOT_MAX_CANDIDATE_ATTEMPTS times per source revision (counted by
// the coordinator at each non-deferred prepare). Returns null while retries
// remain (the caller returns "retry" exactly as before); once the coordinator
// reports the attempts exhausted it keeps the lease and this returns the
// deterministic failure notice for the candidate kind, which the caller posts
// through the normal execute path — outbound validation, source recheck, and
// draft persistence all still apply.
async function failExpensiveAttempt(coordinator: DurableObjectStub, config: BotConfig, requestBase: Record<string, unknown>, leaseToken: string, source: SourcePost, error: unknown, kind: "reply" | "search" | "image"): Promise<string | null> {
  let exhausted = false;
  let attempts = 0;
  const response = await coordinator.fetch("https://coordinator/fail-candidate", postJson({ ...requestBase, leaseToken, maxCandidateAttempts: config.maxCandidateAttempts }));
  if (response.ok) {
    const body: unknown = await response.json();
    if (isRecord(body)) {
      exhausted = body.exhausted === true;
      if (typeof body.attempts === "number") attempts = body.attempts;
    }
  }
  if (!exhausted) {
    await recordFailure(coordinator, source.topic_id, error);
    return null;
  }
  logEvent("candidate_retry_exhausted", { source_post_id: source.id, attempts, kind });
  return kind === "search" ? config.texts.searchFailed : kind === "image" ? config.texts.imageFailed : config.texts.replyFailed;
}
async function discardPendingReply(env: Env, sourcePostId: number): Promise<void> {
  try { await deletePendingReply(env, sourcePostId); }
  catch (error) { logEvent("pending_reply_delete_failed", { source_post_id: sourcePostId, error: errorMessage(error) }); }
}
// One conversational-tool input becomes the keyword-first query chain (see
// buildToolSearchQueries), minus the queries this candidate already searched.
function freshSearchQueries(used: Set<string>, input: string): string[] {
  return buildToolSearchQueries(input).filter((query) => !used.has(query));
}
function postJson(body: unknown): RequestInit { return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }; }
function logRetry(sourcePostId: number, reason: string): void { logEvent("candidate_retry", { source_post_id: sourcePostId, reason }); }
function cursorAt(post: SourcePost, streamIndex: number): PollCursor { return { version: 2, lastPostId: post.id, lastPostNumber: post.post_number, streamIndex }; }
function clampToRecentWindow(cursor: PollCursor, streamLength: number): PollCursor {
  const floor = streamLength - INITIAL_SCAN_WINDOW - 1;
  return floor > cursor.streamIndex ? { ...cursor, streamIndex: floor } : cursor;
}
function sameCursor(a: PollCursor, b: PollCursor): boolean { return a.lastPostId === b.lastPostId && a.lastPostNumber === b.lastPostNumber && a.streamIndex === b.streamIndex; }
async function responseCode(response: Response): Promise<string | null> { try { const value: unknown = await response.clone().json(); return isRecord(value) && typeof value.error === "string" ? value.error : null; } catch { return null; } }
async function sha256(value: string): Promise<string> { const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)); return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join(""); }

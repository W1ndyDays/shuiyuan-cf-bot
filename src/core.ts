export interface Env {
  BOT_COORDINATOR: DurableObjectNamespace;
  BOT_MEMORY: D1Database;
  AI?: Ai;
  DISCOURSE_BASE_URL?: string;
  DISCOURSE_USER_API_KEY?: string;
  DISCOURSE_USER_API_CLIENT_ID?: string;
  DISCOURSE_USER_API_KEY_SECONDARY?: string;
  DISCOURSE_USER_API_CLIENT_ID_SECONDARY?: string;
  BOT_DRY_RUN_DEFAULT?: string;
  BOT_MAX_REPLY_CHARS?: string;
  BOT_MAX_REPLIES_PER_HOUR?: string;
  BOT_MAX_AI_ATTEMPTS_PER_HOUR?: string;
  BOT_TOPIC_COOLDOWN_SECONDS?: string;
  BOT_AUTO_REPLY_TOPIC_ID?: string;
  BOT_MAX_CANDIDATE_ATTEMPTS?: string;
  BOT_TRIGGER_WORD?: string;
  BOT_REPLY_SIGNATURE?: string;
  BOT_AI_MARKER?: string;
  BOT_BACKOFF_MINUTES?: string;
  BOT_SYSTEM_PROMPT?: string;
  BOT_RECENT_ONLY_TOPIC_IDS?: string;
  BOT_CONTEXT_ROUNDS?: string;
  BOT_CONTEXT_CACHE_MINUTES?: string;
  AI_PROVIDER_URL?: string;
  AI_PROVIDER_MODEL?: string;
  AI_PROVIDER_API_KEY?: string;
  AI_PROVIDER_AUTH_HEADER?: string;
  AI_PROVIDER_AUTH_SCHEME?: string;
  AI_PROVIDER_MAX_INPUT_CHARS?: string;
  AI_PROVIDER_MAX_OUTPUT_TOKENS?: string;
  AI_PROVIDER_TIMEOUT_MS?: string;
  AI_PROVIDER_KIND?: string;
  BOT_IMAGE_PROVIDER?: string;
  BOT_IMAGE_MODEL?: string;
  BOT_IMAGE_COMMAND?: string;
  BOT_IMAGE_CAPTION?: string;
  BOT_IMAGE_SIZE?: string;
  BOT_IMAGE_API_URL?: string;
  BOT_IMAGE_API_KEY?: string;
  BOT_IMAGE_AUTH_HEADER?: string;
  BOT_IMAGE_AUTH_SCHEME?: string;
  BOT_IMAGE_TIMEOUT_MS?: string;
  BOT_MAX_IMAGES_PER_HOUR?: string;
  BOT_MAX_IMAGES_PER_DAY?: string;
  BOT_SEARCH_COMMAND?: string;
  BOT_MAX_SEARCHES_PER_HOUR?: string;
  BOT_MAX_SEARCHES_PER_DAY?: string;
  BOT_TOOL_IMAGE_ENABLED?: string;
  BOT_TOOL_SEARCH_ENABLED?: string;
  BOT_TOOL_SEARCH_ROUNDS?: string;
  BOT_DISCOURSE_TIMEOUT_MS?: string;
  BOT_TEXT_IMAGE_CAPTION?: string;
  BOT_TEXT_IMAGE_FAILED?: string;
  BOT_TEXT_IMAGE_TIMEOUT?: string;
  BOT_TEXT_SEARCH_TIMEOUT?: string;
  BOT_TEXT_SEARCH_FAILED?: string;
  BOT_TEXT_REPLY_FAILED?: string;
  BOT_TEXT_SEARCH_FALLBACK?: string;
  BOT_TEXT_SEARCH_NO_RESULTS?: string;
  BOT_TEXT_SEARCH_LINKS_ONLY?: string;
  BOT_TEXT_TOOL_IMAGE_UNAVAILABLE?: string;
  BOT_TEXT_TOOL_IMAGE_BUSY?: string;
  BOT_TEXT_TOOL_SEARCH_UNAVAILABLE?: string;
  BOT_TEXT_TOOL_SEARCH_BUSY?: string;
  BOT_TEXT_TOOL_DISABLED?: string;
}

export type MemoryUpdate =
  | { operation: "upsert"; key: string; content: string }
  | { operation: "delete"; key: string }
  | { operation: "clear" };
export type SourcePost = {
  id: number;
  topic_id: number;
  post_number: number;
  user_id: number;
  username: string;
  raw: string;
  yours: boolean;
  version?: number;
};
export type ConversationContext = {
  conversations: { user_message: string; assistant_reply: string }[];
};
export type MemoryContext = ConversationContext & {
  memories: { key: string; content: string }[];
};
export type PollCursor = {
  version: 2;
  lastPostId: number;
  lastPostNumber: number;
  streamIndex: number;
};
export type PollResult = {
  ok: boolean;
  skipped?: string;
  error?: string;
  scanned?: number;
  candidates?: number;
  replied?: number;
};
export type BotConfig = {
  dryRun: boolean;
  maxReplyChars: number;
  maxRepliesPerHour: number;
  maxAiAttemptsPerHour: number;
  maxCandidateAttempts: number;
  topicCooldownSeconds: number;
  topicIds: number[];
  triggerWord: string | null;
  signature: string;
  aiMarker: string;
  systemPrompt: string;
  recentOnlyTopicIds: number[];
  contextRounds: number;
  contextCacheMinutes: number;
  imageCommand: string;
  imageCaption: string;
  maxImagesPerHour: number;
  maxImagesPerDay: number;
  searchCommand: string;
  maxSearchesPerHour: number;
  maxSearchesPerDay: number;
  toolImageEnabled: boolean;
  toolSearchEnabled: boolean;
  toolSearchRounds: number;
  discourseTimeoutMs: number;
  texts: BotTexts;
};

// Every user-facing fallback/degradation line the bot can post, overridable
// via BOT_TEXT_* vars. Defaults stay plain and reasonably short even though
// ordinary model replies may use any formatting supported by the forum.
export type BotTexts = {
  imageFailed: string;
  imageTimeout: string;
  searchTimeout: string;
  searchFailed: string;
  replyFailed: string;
  searchFallback: string;
  searchNoResults: string;
  searchLinksOnly: string;
  toolImageUnavailable: string;
  toolImageBusy: string;
  toolSearchUnavailable: string;
  toolSearchBusy: string;
  toolDisabled: string;
};

export const DEFAULT_TEXTS: BotTexts = {
  imageFailed: "这张图画不出来，换个描述试试 :weary_cat:",
  imageTimeout: "画图超时了，稍后再让窝画一次 :weary_cat:",
  searchTimeout: "搜索超时了，稍后再问窝一次 :weary_cat:",
  searchFailed: "搜索接连失败，这条窝先放弃了，稍后换个说法问窝 :weary_cat:",
  replyFailed: "窝试了好几次都没回上这条，先跳过了，稍后再叫窝一次 :weary_cat:",
  searchFallback: "综合整理没写完，不过帮你把搜到的话题整理在下面了，点链接看看：",
  searchNoResults: "帮你搜了一圈，暂时没找到和这个问题相关的讨论，换个说法再试试？",
  searchLinksOnly: "看链接：",
  toolImageUnavailable: "画图额度用完了，明天再来找窝画 :weary_cat:",
  toolImageBusy: "窝手上还有图没画完，稍等一下再要这张 :pig:",
  toolSearchUnavailable: "搜索额度用完了，明天再帮泥查 :weary_cat:",
  toolSearchBusy: "窝还在查上一个问题，这个稍后再问一次 :pig:",
  toolDisabled: "窝现在用不了这个功能，先聊点别的 :pig:",
};

// A timeout anywhere in the toolchain (LLM, image provider, or Discourse) is
// reported to the user as a deterministic notice instead of a silent retry —
// a hanging provider would otherwise leave the question unanswered forever.
export function isTimeoutError(error: unknown): boolean {
  return error instanceof HttpError && (error.code === "image_provider_timeout" || error.code === "ai_timeout" || error.code === "discourse_timeout");
}

export const DEFAULT_BASE_URL = "https://shuiyuan.sjtu.edu.cn";
export const COORDINATOR_NAME = "global-reply-coordinator";
export const MAX_CONVERSATIONS_PER_USER = 50;
export const MAX_MEMORIES_PER_USER = 20;
export const MAX_MEMORY_UPDATES = 5;
export const MAX_MEMORY_CONTENT_CHARS = 500;

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail?: unknown;
  readonly headers?: HeadersInit;

  constructor(status: number, code: string, detail?: unknown, headers?: HeadersInit) {
    super(code);
    this.status = status;
    this.code = code;
    this.detail = detail;
    this.headers = headers;
  }
}

export class AiRefusalError extends Error {
  readonly category?: string;
  readonly explanation?: string;

  constructor(category?: string, explanation?: string) {
    super("AI provider refused the request");
    this.category = category;
    this.explanation = explanation;
  }
}

export class AiFormatError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export function loadConfig(env: Env): BotConfig {
  baseUrl(env);
  if (env.DISCOURSE_USER_API_CLIENT_ID_SECONDARY?.trim() && !env.DISCOURSE_USER_API_KEY_SECONDARY?.trim()) {
    throw new HttpError(503, "invalid_configuration", "DISCOURSE_USER_API_CLIENT_ID_SECONDARY requires DISCOURSE_USER_API_KEY_SECONDARY.");
  }
  const topicIds = parseTopicIds(env.BOT_AUTO_REPLY_TOPIC_ID, "BOT_AUTO_REPLY_TOPIC_ID");
  const triggerWord = optionalString(env.BOT_TRIGGER_WORD, "BOT_TRIGGER_WORD");
  if ((topicIds.length === 0) !== (triggerWord === null)) {
    throw new HttpError(503, "invalid_configuration", "BOT_AUTO_REPLY_TOPIC_ID and BOT_TRIGGER_WORD must both be configured or both be empty.");
  }
  const config: BotConfig = {
    dryRun: strictBoolean(env.BOT_DRY_RUN_DEFAULT, "BOT_DRY_RUN_DEFAULT", true),
    maxReplyChars: positiveInt(env.BOT_MAX_REPLY_CHARS, "BOT_MAX_REPLY_CHARS", 1000),
    maxRepliesPerHour: positiveInt(env.BOT_MAX_REPLIES_PER_HOUR, "BOT_MAX_REPLIES_PER_HOUR", 3),
    maxAiAttemptsPerHour: positiveInt(env.BOT_MAX_AI_ATTEMPTS_PER_HOUR, "BOT_MAX_AI_ATTEMPTS_PER_HOUR", 6),
    maxCandidateAttempts: parseCandidateAttempts(env.BOT_MAX_CANDIDATE_ATTEMPTS),
    topicCooldownSeconds: parseCooldownSeconds(env.BOT_TOPIC_COOLDOWN_SECONDS),
    topicIds,
    triggerWord,
    signature: env.BOT_REPLY_SIGNATURE?.trim() ?? "",
    aiMarker: env.BOT_AI_MARKER?.trim() ?? "",
    systemPrompt: env.BOT_SYSTEM_PROMPT?.trim() ?? "",
    recentOnlyTopicIds: parseTopicIds(env.BOT_RECENT_ONLY_TOPIC_IDS, "BOT_RECENT_ONLY_TOPIC_IDS"),
    contextRounds: parseContextRounds(env.BOT_CONTEXT_ROUNDS),
    contextCacheMinutes: parseContextCacheMinutes(env.BOT_CONTEXT_CACHE_MINUTES),
    imageCommand: imageCommandField(env.BOT_IMAGE_COMMAND),
    imageCaption: imageCaptionField(env.BOT_IMAGE_CAPTION),
    maxImagesPerHour: positiveInt(env.BOT_MAX_IMAGES_PER_HOUR, "BOT_MAX_IMAGES_PER_HOUR", 2),
    maxImagesPerDay: positiveInt(env.BOT_MAX_IMAGES_PER_DAY, "BOT_MAX_IMAGES_PER_DAY", 10),
    searchCommand: searchCommandField(env.BOT_SEARCH_COMMAND),
    maxSearchesPerHour: positiveInt(env.BOT_MAX_SEARCHES_PER_HOUR, "BOT_MAX_SEARCHES_PER_HOUR", 4),
    maxSearchesPerDay: positiveInt(env.BOT_MAX_SEARCHES_PER_DAY, "BOT_MAX_SEARCHES_PER_DAY", 20),
    toolImageEnabled: strictBoolean(env.BOT_TOOL_IMAGE_ENABLED, "BOT_TOOL_IMAGE_ENABLED", true),
    toolSearchEnabled: strictBoolean(env.BOT_TOOL_SEARCH_ENABLED, "BOT_TOOL_SEARCH_ENABLED", true),
    toolSearchRounds: parseToolSearchRounds(env.BOT_TOOL_SEARCH_ROUNDS),
    discourseTimeoutMs: positiveInt(env.BOT_DISCOURSE_TIMEOUT_MS, "BOT_DISCOURSE_TIMEOUT_MS", 20000),
    texts: {
      imageFailed: textField(env.BOT_TEXT_IMAGE_FAILED, DEFAULT_TEXTS.imageFailed),
      imageTimeout: textField(env.BOT_TEXT_IMAGE_TIMEOUT, DEFAULT_TEXTS.imageTimeout),
      searchTimeout: textField(env.BOT_TEXT_SEARCH_TIMEOUT, DEFAULT_TEXTS.searchTimeout),
      searchFailed: textField(env.BOT_TEXT_SEARCH_FAILED, DEFAULT_TEXTS.searchFailed),
      replyFailed: textField(env.BOT_TEXT_REPLY_FAILED, DEFAULT_TEXTS.replyFailed),
      searchFallback: textField(env.BOT_TEXT_SEARCH_FALLBACK, DEFAULT_TEXTS.searchFallback),
      searchNoResults: textField(env.BOT_TEXT_SEARCH_NO_RESULTS, DEFAULT_TEXTS.searchNoResults),
      searchLinksOnly: textField(env.BOT_TEXT_SEARCH_LINKS_ONLY, DEFAULT_TEXTS.searchLinksOnly),
      toolImageUnavailable: textField(env.BOT_TEXT_TOOL_IMAGE_UNAVAILABLE, DEFAULT_TEXTS.toolImageUnavailable),
      toolImageBusy: textField(env.BOT_TEXT_TOOL_IMAGE_BUSY, DEFAULT_TEXTS.toolImageBusy),
      toolSearchUnavailable: textField(env.BOT_TEXT_TOOL_SEARCH_UNAVAILABLE, DEFAULT_TEXTS.toolSearchUnavailable),
      toolSearchBusy: textField(env.BOT_TEXT_TOOL_SEARCH_BUSY, DEFAULT_TEXTS.toolSearchBusy),
      toolDisabled: textField(env.BOT_TEXT_TOOL_DISABLED, DEFAULT_TEXTS.toolDisabled),
    },
  };
  if (config.searchCommand && config.searchCommand === config.imageCommand) {
    throw new HttpError(503, "invalid_configuration", "BOT_SEARCH_COMMAND must differ from BOT_IMAGE_COMMAND.");
  }
  return config;
}

// A user-facing fallback line: control characters stripped and length capped
// so one bad override cannot blow the reply budget.
function textField(value: string | undefined, fallback: string): string {
  if (value === undefined) return fallback;
  const cleaned = value.replace(/[\x00-\x1F\x7F]/g, "").trim();
  return characterCount(cleaned) > 0 && characterCount(cleaned) <= 200 ? cleaned : fallback;
}

// How many non-deferred leases (= real AI/search/image processing attempts) one
// candidate may burn per source revision before the bot stops retrying and posts
// a deterministic failure notice instead. Deferred draft re-sends never count.
function parseCandidateAttempts(value: string | undefined): number {
  if (value === undefined || !value.trim()) return 3;
  if (!/^([1-9]|10)$/.test(value.trim())) throw new HttpError(503, "invalid_configuration", "BOT_MAX_CANDIDATE_ATTEMPTS must be an integer between 1 and 10.");
  return Number(value.trim());
}

// Conversational search-tool rounds per candidate: each round consumes one
// search-budget attempt and one LLM call, so the ceiling keeps the worst-case
// wall clock (3 LLM timeouts + forum GETs) inside the 5-minute prepare lease.
// 1 disables refinement (single query + forced answer); default 2.
function parseToolSearchRounds(value: string | undefined): number {
  if (value === undefined || !value.trim()) return 2;
  if (!/^[1-3]$/.test(value.trim())) throw new HttpError(503, "invalid_configuration", "BOT_TOOL_SEARCH_ROUNDS must be an integer between 1 and 3.");
  return Number(value.trim());
}

// Conversation-context rounds passed to the AI. A saved, operator-adjustable
// value (wrangler.toml / dashboard env); 0 disables context, default 5.
function parseContextRounds(value: string | undefined): number {
  if (value === undefined || !value.trim()) return 5;
  if (!/^\d+$/.test(value.trim())) throw new HttpError(503, "invalid_configuration", "BOT_CONTEXT_ROUNDS must be an integer between 0 and 50.");
  const rounds = Number(value.trim());
  if (rounds > 50) throw new HttpError(503, "invalid_configuration", "BOT_CONTEXT_ROUNDS must be an integer between 0 and 50.");
  return rounds;
}

// How long an idle conversation may keep its frozen context prefix before the
// prefix re-rolls to the newest preset rounds (the provider cache is cold by
// then, so the re-roll costs nothing). 0 = only the round cap re-rolls.
function parseContextCacheMinutes(value: string | undefined): number {
  if (value === undefined || !value.trim()) return 120;
  if (!/^\d+$/.test(value.trim()) || Number(value.trim()) > 1440) throw new HttpError(503, "invalid_configuration", "BOT_CONTEXT_CACHE_MINUTES must be an integer between 0 and 1440.");
  return Number(value.trim());
}

// The image subcommand word placed right after the trigger word ("【bot】画：…").
// Empty disables image-command detection entirely. The caption is the fixed
// body the bot posts above the image; it still passes the protocol validator
// at execute time so empty/control/trigger-bearing captions fail closed.
function imageCommandField(value: string | undefined): string {
  const result = value?.trim() ?? "";
  if (!result) return "画";
  if (characterCount(result) > 20 || /[\r\n]/.test(result)) throw new HttpError(503, "invalid_configuration", "BOT_IMAGE_COMMAND must be a single word of at most 20 characters.");
  return result;
}
function imageCaptionField(value: string | undefined): string {
  const result = value?.trim() ?? "";
  if (!result) return "画好了～";
  if (characterCount(result) > 200) throw new HttpError(503, "invalid_configuration", "BOT_IMAGE_CAPTION is too long.");
  return result;
}

// The search subcommand word placed right after the trigger word ("【bot】搜：…").
// Empty disables search-command detection entirely. loadConfig rejects a value
// equal to the image command so one post can never parse as both.
function searchCommandField(value: string | undefined): string {
  const result = value?.trim() ?? "";
  if (!result) return "搜";
  if (characterCount(result) > 20 || /[\r\n]/.test(result)) throw new HttpError(503, "invalid_configuration", "BOT_SEARCH_COMMAND must be a single word of at most 20 characters.");
  return result;
}

export function baseUrl(env: Env): string {
  const configured = env.DISCOURSE_BASE_URL?.trim() || DEFAULT_BASE_URL;
  let url: URL;
  try { url = new URL(configured); } catch { throw new HttpError(503, "invalid_configuration", "DISCOURSE_BASE_URL is invalid."); }
  if (url.origin !== DEFAULT_BASE_URL || !["", "/"].includes(url.pathname) || url.search || url.hash || url.username || url.password) {
    throw new HttpError(503, "invalid_configuration", `DISCOURSE_BASE_URL must be exactly ${DEFAULT_BASE_URL}.`);
  }
  return DEFAULT_BASE_URL;
}

export function coordinatorStub(env: Env): DurableObjectStub {
  if (!env.BOT_COORDINATOR) throw new HttpError(503, "missing_coordinator", "BOT_COORDINATOR is not configured.");
  return env.BOT_COORDINATOR.get(env.BOT_COORDINATOR.idFromName(COORDINATOR_NAME));
}

export function buildReplyText(reply: string, config: Pick<BotConfig, "signature" | "aiMarker">): string {
  const text = reply.trim();
  const parts = [text];
  if (config.signature) parts.push(config.signature);
  if (config.aiMarker) parts.push(config.aiMarker);
  return parts.join("\n\n");
}

// Only the coordinator composes the generated image's upload:// markup from a
// short_url produced by our own Discourse upload.
export const IMAGE_REPLY_ALT = "AI 生成图片";
const UPLOAD_SHORT_URL_PATTERN = /^upload:\/\/[A-Za-z0-9]{4,}\.[A-Za-z0-9]{1,10}$/;
export function isValidUploadShortUrl(value: string): boolean { return UPLOAD_SHORT_URL_PATTERN.test(value); }
export function buildImageReplyText(caption: string, shortUrl: string): string {
  return `${caption.trim()}\n\n![${IMAGE_REPLY_ALT}](${shortUrl})`;
}

// A search reply's trusted reference list is composed here from a numeric topic
// ID and a sanitized title. Model-authored links may also appear in the report.
export type SearchTopicRef = { topicId: number; title: string };
export const MAX_SEARCH_REFS = 5;
export function sanitizeSearchRefTitle(value: string): string {
  return truncateChars(value.replace(/[\[\]()<>\n\r\t]/g, " ").replace(/\s+/g, " ").trim(), 120);
}
export function buildSearchReplyText(report: string, refs: SearchTopicRef[]): string {
  const lines = refs.slice(0, MAX_SEARCH_REFS).map((ref, index) => `[${index + 1} ${ref.title}](${DEFAULT_BASE_URL}/t/${ref.topicId})`);
  return lines.length === 0 ? report.trim() : `${report.trim()}\n\n相关讨论：\n${lines.join("\n")}`;
}

export function isOwnPost(raw: string, aiMarker: string): boolean {
  return aiMarker !== "" && raw.trimEnd().endsWith(aiMarker);
}

export function matchesTrigger(raw: string, triggerWord: string): boolean {
  return raw.trimStart().startsWith(triggerWord);
}

export function characterCount(value: string): number { return [...value].length; }
export function truncateChars(value: string, max: number): string { return characterCount(value) <= max ? value : [...value].slice(0, max).join(""); }
export function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
export function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
export function json(body: unknown, status = 200, headers?: HeadersInit): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...headers } });
}
export function errorResponse(error: unknown): Response {
  if (error instanceof HttpError) return json({ ok: false, error: error.code, detail: error.detail }, error.status, error.headers);
  return json({ ok: false, error: "internal_error", detail: errorMessage(error) }, 500);
}
export function logEvent(event: string, detail: Record<string, string | number | boolean | null>): void {
  console.log(JSON.stringify({ event, ...detail }));
}

export function parseMemoryUpdates(value: unknown): MemoryUpdate[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_MEMORY_UPDATES) throw new AiFormatError("memory_updates must contain at most 5 entries");
  const seen = new Set<string>();
  const updates = value.map((item): MemoryUpdate => {
    if (!isRecord(item) || typeof item.operation !== "string") throw new AiFormatError("invalid memory update");
    if (item.operation === "clear") {
      if (Object.keys(item).some((key) => key !== "operation")) throw new AiFormatError("invalid memory clear");
      return { operation: "clear" };
    }
    if (item.operation !== "upsert" && item.operation !== "delete") throw new AiFormatError("invalid memory operation");
    if (typeof item.key !== "string") throw new AiFormatError("invalid memory update");
    const key = item.key.trim();
    if (!/^[a-z][a-z0-9]*(?:[._:-][a-z0-9]+)*$/.test(key) || characterCount(key) > 64 || seen.has(key)) throw new AiFormatError("invalid memory update");
    seen.add(key);
    if (item.operation === "delete") {
      if (Object.keys(item).some((field) => field !== "operation" && field !== "key")) throw new AiFormatError("invalid memory delete");
      return { operation: "delete", key };
    }
    if (Object.keys(item).some((field) => field !== "operation" && field !== "key" && field !== "content")) throw new AiFormatError("invalid memory update");
    if (typeof item.content !== "string") throw new AiFormatError("invalid memory update");
    const content = item.content.trim();
    if (!content || characterCount(content) > MAX_MEMORY_CONTENT_CHARS) throw new AiFormatError("invalid memory update");
    return { operation: "upsert", key, content };
  });
  if (updates.some((update) => update.operation === "clear") && updates.length !== 1) throw new AiFormatError("memory clear must be the only update");
  return updates;
}

export function hasForgetOperation(updates: MemoryUpdate[]): boolean {
  return updates.some((update) => update.operation === "delete" || update.operation === "clear");
}

function strictBoolean(value: string | undefined, name: string, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new HttpError(503, "invalid_configuration", `${name} must be a boolean.`);
}
function positiveInt(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  if (!/^[1-9]\d*$/.test(value.trim())) throw new HttpError(503, "invalid_configuration", `${name} must be a positive integer.`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new HttpError(503, "invalid_configuration", `${name} is outside the supported range.`);
  return parsed;
}
function parseTopicIds(value: string | undefined, name: string): number[] {
  if (value === undefined || value.trim() === "") return [];
  const parts = value.split(",").map((part) => part.trim());
  if (parts.length < 1 || parts.length > 20) throw new HttpError(503, "invalid_configuration", `${name} must contain 1-20 comma-separated topic ids.`);
  const result: number[] = [];
  for (const part of parts) {
    if (!/^[1-9]\d*$/.test(part)) throw new HttpError(503, "invalid_configuration", `${name} must be comma-separated positive integers.`);
    const id = Number(part);
    if (!Number.isSafeInteger(id)) throw new HttpError(503, "invalid_configuration", `${name} value out of range.`);
    if (!result.includes(id)) result.push(id);
  }
  return result;
}
function optionalString(value: string | undefined, name: string): string | null {
  if (value === undefined || value.trim() === "") return null;
  const result = value.trim();
  if (characterCount(result) > 100) throw new HttpError(503, "invalid_configuration", `${name} is too long.`);
  return result;
}

// Backoff schedule in minutes, indexed by consecutive failure count (1-based).
// Default: [1, 2, 4, 8, 16, 30, 60]. A testing deployment may shorten this, e.g.
// "0,0,0,0,0,0,0" for a retry every Cron minute.
// Topic cooldown in seconds after a successful reply. 0 disables the cooldown (testing).
export function parseCooldownSeconds(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 3600;
  if (!/^(0|[1-9]\d*)$/.test(value.trim())) throw new HttpError(503, "invalid_configuration", "BOT_TOPIC_COOLDOWN_SECONDS must be a nonnegative integer.");
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new HttpError(503, "invalid_configuration", "BOT_TOPIC_COOLDOWN_SECONDS is outside the supported range.");
  return parsed;
}

export function parseBackoffMinutes(value: string | undefined): number[] {
  if (value === undefined || value.trim() === "") return [1, 2, 4, 8, 16, 30, 60];
  const parts = value.split(",").map((part) => part.trim());
  if (parts.length < 1 || parts.length > 20) throw new HttpError(503, "invalid_configuration", "BOT_BACKOFF_MINUTES must contain 1-20 comma-separated minutes.");
  return parts.map((part) => {
    if (!/^\d+$/.test(part)) throw new HttpError(503, "invalid_configuration", "BOT_BACKOFF_MINUTES must be comma-separated nonnegative integers.");
    const num = Number(part);
    if (!Number.isSafeInteger(num) || num > 10080) throw new HttpError(503, "invalid_configuration", "BOT_BACKOFF_MINUTES value out of range.");
    return num;
  });
}

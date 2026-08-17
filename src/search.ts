import { isRecord, logEvent, sanitizeSearchRefTitle, truncateChars, type BotConfig, type ConversationContext, type Env, type SearchTopicRef, type SourcePost } from "./core.ts";
import { generateReply, generateText } from "./ai.ts";
import { fetchSearch, fetchTopicPage, type SearchHit } from "./discourse.ts";

// Bounded "lite" deep search, ported from the Shuiyuan deep-search extension's
// pure pipeline (planner -> forum search -> topic read-through -> synthesis)
// with hard caps so one candidate stays well inside the Cron CPU/wall budget:
// at most 2 LLM calls, 3 search GETs, and 4 topic-page reads.

const MAX_QUESTION_CHARS = 300;
const MAX_QUERIES = 3;
const MAX_TOPICS = 4;
const POSTS_PER_TOPIC = 5;
const POST_EXCERPT_CHARS = 600;
// Materials stay below AI_PROVIDER_MAX_INPUT_CHARS so the utility call never
// overflows the provider's input budget.
const MATERIAL_BUDGET_CHARS = 6000;
const REPORT_CHARS = 650;

// A search command is the trigger word immediately followed by the search
// command and a colon (full- or half-width), e.g. "【bot】搜：食堂哪个窗口好吃".
// Without the colon ("【bot】搜一下") the post stays an ordinary chat post.
export function parseSearchCommand(raw: string, triggerWord: string, searchCommand: string): string | null {
  if (!triggerWord || !searchCommand) return null;
  const text = raw.trimStart();
  if (!text.startsWith(triggerWord)) return null;
  const rest = text.slice(triggerWord.length);
  if (!rest.startsWith(searchCommand)) return null;
  const after = rest.slice(searchCommand.length);
  const separator = after.startsWith("：") ? "：" : after.startsWith(":") ? ":" : null;
  if (separator === null) return null;
  const question = after.slice(separator.length).trim();
  return question ? question : null;
}

// Explicit natural-language search requests use the same bounded deep-search
// pipeline as "搜：" instead of first paying for a chat/tool-decision call.
// This mirrors the read-only Shuiyuan command's intent routing: requests such
// as "搜一搜", "帮我查", and "有没有关于..." deterministically mean search.
// Negative requests stay ordinary chat, and vague mentions of search without
// an actionable query are ignored.
const SEARCH_NEGATION_RE = /(?:不(?:用|要|必|想)?|别|无需|甭)(?:再)?(?:搜(?:索|搜)?|查(?:找|询|查)?)/;
const SEARCH_INTENT_RE = /(?:搜一搜|搜搜|搜索|搜一下|搜下|查一查|查查|查找|查询|查一下|查下|找一找|找找|找一下)/;
const SEARCH_CONDITIONAL_SUFFIX_RE = /(?:如果|要是)?不(?:知道|确定|清楚)(?:的话)?(?:就)?$/;

export function parseSearchRequest(raw: string, triggerWord: string, searchCommand: string): string | null {
  const direct = parseSearchCommand(raw, triggerWord, searchCommand);
  if (direct !== null) return direct;
  if (!triggerWord || !searchCommand) return null;
  const text = raw.trimStart();
  if (!text.startsWith(triggerWord)) return null;
  const body = text.slice(triggerWord.length).trim();
  if (!body || SEARCH_NEGATION_RE.test(body)) return null;

  const about = /^(?:请|麻烦)?(?:你)?(?:帮我)?(?:看看)?有没有(?:关于)?(.+?)(?:的)?(?:帖子|话题|讨论|内容|信息|消息)?[？?。！!]*$/.exec(body);
  if (about) return cleanSearchIntentQuestion(about[1]);

  const intent = SEARCH_INTENT_RE.exec(body);
  if (!intent || intent.index === undefined) return null;
  const before = body.slice(0, intent.index)
    .replace(/[，,。！？!?\s]+$/g, "")
    .replace(SEARCH_CONDITIONAL_SUFFIX_RE, "")
    .replace(/[，,。！？!?\s]+$/g, "");
  const after = body.slice(intent.index + intent[0].length)
    .replace(/^(?:看|看看|一下|一下看|看一下)?[：:，,。！？!?\s]*/g, "")
    .replace(/(?:告诉我|跟我说说|说说|看看)[。！？!?\s]*$/g, "")
    .trim();
  return cleanSearchIntentQuestion(intent.index === 0 || /^(?:请|麻烦)?你?(?:再)?(?:帮我|给我)?\s*$/.test(before) ? after : before);
}

function cleanSearchIntentQuestion(value: string): string | null {
  const cleaned = normalizeSearchQuestion(value
    .replace(/^(?:请|麻烦)?你?(?:再)?(?:帮我|给我)?\s*/g, "")
    .replace(/^(?:关于)\s*/g, "")
    .replace(/[，,。！？!?\s]+$/g, ""));
  return cleaned || null;
}

export function normalizeSearchQuestion(question: string): string {
  return truncateChars(question.replace(/\s+/g, " ").trim(), MAX_QUESTION_CHARS);
}

// Deterministic keyword extraction for forum search. Discourse full-text
// search ANDs every token, so interrogative scaffolding can turn a findable
// subject into a zero-hit query. The prompt asks for bare keywords; this pass
// handles inputs that still arrive as question sentences. Operator/phrase
// queries (user:、@名、#、引号) pass through untouched, and anything that would
// strip to nothing falls back to the normalized input.
const KEYWORD_OPERATOR_RE = /[@#:"]/;
const KEYWORD_SENTENCE_RE = /[。？！?!；;\n]/;
// Politeness / search-framing / question-leading prefixes; looped because
// they stack（"帮我搜搜什么是终末地"）. The English branch needs its own \b
// (CJK characters never form \b boundaries).
const KEYWORD_PREFIX_RE = /^(?:请问|请教|麻烦问下|想问下|问一下|有人知道|有谁知道|谁知道|你知道|知不知道|想知道|我想知道|帮我查查|帮我查|帮我搜搜|帮我搜|帮我看看|帮我找找|搜一下|搜搜|查一下|查查|找一下|介绍一下|科普一下|说说|讲讲|什么是|啥是|谁是|如何评价|怎么评价|如何看待|怎么看待|有没有关于|有没有|关于|(?:what|who|which)(?:'s|\s+(?:is|are|was|were))\b|(?:tell me about|search for|look up|find)\b)\s*/i;
// Subject-first connectors: everything from the connector on is question
// scaffolding（"终末地是什么游戏" → "终末地"）. Cut only when a subject
// precedes（index > 0）; a leading connector belongs to the subject that
// follows and is left alone.
const KEYWORD_CUT_RE = /是什么|是啥|是谁|是哪[个家里些位儿种款]|是不是|是干什么|是干嘛|是做什么|叫什么|指的是什么|指什么|什么意思|啥意思|什么梗|什么来头|什么时候|啥时候|多少钱|算不算|能不能|会不会|好不好|好玩吗|好玩不|好用吗|靠谱吗|怎么样|怎样|怎么|咋样|如何|哪个|哪家|哪里|哪些|哪位|哪儿|干什么|干嘛|做什么/;
// Bridging connectors whose two sides are both content（"水源有哪些老梗" →
// "水源 老梗"）.
const KEYWORD_JOIN_RE = /有哪些|有没有|有无/g;
// Trailing wrappers: "…的帖子/相关讨论" tails and sentence-final question
// particles. 的 is guarded against 目的/标的; 了/吧/么 stay（崩了、贴吧、
// 什么 are content more often than particles）.
const KEYWORD_SUFFIX_RE = /(?:(?:的|相关的|相关)(?:帖子|话题|讨论|内容|信息)|相关|(?<![目标])的|[吗呢呀啊嘛哇])$/;

export function extractSearchKeywords(input: string): string {
  const normalized = normalizeSearchQuestion(input);
  if (KEYWORD_OPERATOR_RE.test(normalized)) return normalized;
  let text = (normalized.replace(/[“”「」『』]/g, "").split(KEYWORD_SENTENCE_RE).find((part) => part.trim()) ?? "").trim();
  text = text.replace(/[，、,]/g, " ");
  for (let pass = 0; pass < 4; pass += 1) {
    const stripped = text.replace(KEYWORD_PREFIX_RE, "").trimStart();
    if (stripped === text) break;
    text = stripped;
  }
  text = text.replace(KEYWORD_JOIN_RE, " ");
  const cut = KEYWORD_CUT_RE.exec(text);
  if (cut && cut.index > 0) text = text.slice(0, cut.index);
  for (let pass = 0; pass < 6; pass += 1) {
    const stripped = text.replace(KEYWORD_SUFFIX_RE, "").replace(/[?？!！.。,\s]+$/, "");
    if (stripped === text) break;
    text = stripped;
  }
  const keywords = normalizeSearchQuestion(text);
  return keywords || normalized;
}

// The conversational tool path has no planner LLM, so the model's input is
// the whole query plan: search the extracted keywords first (highest recall
// under AND semantics), keep the original input as a lower-priority fallback
// (only fetched while fewer than MAX_TOPICS topics were found), and let
// buildSearchQueries add the username operator chain and dedupe.
export function buildToolSearchQueries(input: string): string[] {
  const normalized = normalizeSearchQuestion(input);
  const keywords = extractSearchKeywords(normalized);
  return buildSearchQueries(keywords, [keywords, normalized]);
}

export type SearchOutcome = { report: string; refs: SearchTopicRef[]; degraded: string[] | null };

// Tolerant JSON extraction for LLM output: direct parse, fenced block, then a
// brace-balanced scan of the first object/array (ported from the extension's
// extractJson). Returns null when nothing parseable is found.
export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
  for (const candidate of [fenced ? fenced[1].trim() : null, trimmed]) {
    if (!candidate) continue;
    try { return JSON.parse(candidate); } catch { /* try the next form */ }
  }
  const start = trimmed.search(/[[{]/);
  if (start < 0) return null;
  const opener = trimmed[start];
  const closer = opener === "{" ? "}" : "]";
  let depth = 0, inString = false, escaped = false;
  for (let index = start; index < trimmed.length; index += 1) {
    const ch = trimmed[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === opener) depth += 1;
    else if (ch === closer) {
      depth -= 1;
      if (depth === 0) {
        try { return JSON.parse(trimmed.slice(start, index + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

export async function runForumSearch(env: Env, question: string, config: BotConfig, source: SourcePost, context: ConversationContext): Promise<SearchOutcome> {
  const normalized = normalizeSearchQuestion(question);
  // Phase 1: plan queries. A likely username lookup skips the planner LLM
  // entirely — the deterministic @handle/user:handle operator chain already
  // fills every query slot, so a planner call would be paid for and then
  // discarded by buildSearchQueries anyway. Any planner failure degrades to
  // the keyword-stripped question (raw question as fallback), which keeps the
  // candidate definitive instead of burning a retry.
  let queries: string[] = [];
  const degraded: string[] = [];
  if (likelyUsernameHandle(normalized) !== null) {
    logEvent("search_planner_skipped", { reason: "username_fast_path" });
  } else {
    try {
      queries = parsePlannerQueries(await generateText(env, config, source, context, null, { planSearch: normalized }));
    } catch (error) {
      logEvent("search_planner_failed", { error: error instanceof Error ? error.message : String(error) });
    }
    if (queries.length === 0) degraded.push("planner");
  }
  const finalQueries = buildSearchQueries(normalized, queries.length > 0 ? queries : [extractSearchKeywords(normalized), normalized]);

  // Phases 2-3: search and read through the hits.
  const collected = await collectSearchMaterials(env, finalQueries);
  if (collected.refs.length === 0) return { report: config.texts.searchNoResults, refs: [], degraded: [...degraded, "no_results"] };

  // Phase 4: synthesis. A synthesis failure degrades to the deterministic
  // fallback report plus the real links (the extension's localReport step).
  let report: string | null = null;
  try {
    const raw = (await generateReply(env, config, source, context, collected.materials, { suppressTools: true, forceReport: true })).reply;
    const trimmed = raw.trim();
    if (trimmed) report = truncateChars(trimmed, REPORT_CHARS);
  } catch (error) {
    logEvent("search_synthesis_failed", { error: error instanceof Error ? error.message : String(error) });
  }
  if (report === null) return { report: config.texts.searchFallback, refs: collected.refs, degraded: [...degraded, "synthesis"] };
  return { report, refs: collected.refs, degraded: degraded.length > 0 ? degraded : null };
}

export type SearchMaterials = { materials: string; refs: SearchTopicRef[] };

// The shared search + topic read-through phase for both the "搜：" command
// pipeline and the conversational tool path. Throws only when every query
// fails (network/429/5xx) so the caller can retry with backoff.
export async function collectSearchMaterials(env: Env, queries: string[]): Promise<SearchMaterials> {
  if (queries.length === 0) throw new Error("search_without_queries");
  const hits: SearchHit[] = [];
  const seen = new Set<number>();
  let failures = 0;
  let lastError: unknown = null;
  for (const query of queries) {
    let result: SearchHit[];
    try { result = await fetchSearch(env, query, MAX_TOPICS); }
    catch (error) {
      failures += 1;
      lastError = error;
      continue;
    }
    for (const hit of result) {
      if (hits.length >= MAX_TOPICS || seen.has(hit.topicId)) continue;
      seen.add(hit.topicId);
      hits.push(hit);
    }
    if (hits.length >= MAX_TOPICS) break;
  }
  if (failures === queries.length) throw lastError ?? new Error("search_all_queries_failed");
  // Pair each hit with its sanitized ref up front so a title that sanitizes to
  // nothing cannot shift the hit/ref alignment (and with it the author line).
  const entries = hits
    .map((hit) => ({ hit, ref: { topicId: hit.topicId, title: sanitizeSearchRefTitle(hit.title) } }))
    .filter((entry) => entry.ref.title !== "");
  const refs = entries.map((entry) => entry.ref);
  if (refs.length === 0) return { materials: "", refs: [] };
  const materials: string[] = [];
  let budget = MATERIAL_BUDGET_CHARS;
  for (let index = 0; index < entries.length && budget > 0; index += 1) {
    const { hit, ref } = entries[index];
    let excerpts = "";
    try {
      const posts = await fetchTopicPage(env, hit.topicId, 0);
      // Each excerpt names its floor and author so the synthesis step never
      // attributes an ordinary floor's words to the account being asked about.
      excerpts = [...posts.values()].filter((post) => post.raw).slice(0, POSTS_PER_TOPIC)
        .map((post) => `${post.post_number}楼 @${post.username}：${truncateChars(post.raw.replace(/\s+/g, " ").trim(), POST_EXCERPT_CHARS)}`)
        .join("\n");
    } catch (error) {
      logEvent("search_topic_read_failed", { topic_id: hit.topicId, error: error instanceof Error ? error.message : String(error) });
    }
    const hitAuthor = hit.username ? `命中帖作者：@${hit.username}${hit.postNumber !== undefined ? `（${hit.postNumber} 楼）` : ""}` : "";
    const block = [`[${index + 1}] 《${ref.title}》（话题 ${ref.topicId}）`, hitAuthor, hit.blurb ? `搜索摘要：${hit.blurb}` : "", excerpts].filter(Boolean).join("\n");
    if (characterLen(block) > budget) break;
    budget -= characterLen(block);
    materials.push(block);
  }
  return { materials: materials.join("\n\n"), refs };
}

// Add deterministic username operators for short ASCII handles. Discourse can
// reject a bare three-character query as too short, while @name/user:name are
// valid, higher-signal searches. The planner still supplies the general cases;
// this guard covers both direct search and conversational tool inputs.
export function buildSearchQueries(question: string, planned: string[]): string[] {
  const normalized = normalizeSearchQuestion(question);
  const handle = likelyUsernameHandle(normalized);
  const candidates = handle
    ? [`@${handle}`, `user:${handle}`, `${handle} 水源 用户`, ...planned]
    : planned;
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of candidates) {
    const query = truncateChars(item.replace(/\s+/g, " ").trim(), 100);
    if (!query || seen.has(query)) continue;
    seen.add(query);
    result.push(query);
    if (result.length >= MAX_QUERIES) break;
  }
  return result.length > 0 ? result : [normalized];
}

function likelyUsernameHandle(question: string): string | null {
  const handles = [...question.matchAll(/(?:^|[^A-Za-z0-9_])@?([A-Za-z][A-Za-z0-9_]{1,19})(?=$|[^A-Za-z0-9_])/g)].map((match) => match[1]);
  if (handles.length !== 1) return null;
  const handle = handles[0];
  if (question === handle || question === `@${handle}` || /(?:用户|账号|用户名|是谁|哪位|哪个人|who)/i.test(question)) return handle;
  return null;
}

function parsePlannerQueries(raw: string): string[] {
  const parsed = extractJson(raw);
  if (!isRecord(parsed) || !Array.isArray(parsed.queries)) return [];
  const queries: string[] = [];
  for (const item of parsed.queries) {
    if (typeof item !== "string") continue;
    const normalized = truncateChars(item.replace(/\s+/g, " ").trim(), 100);
    if (normalized) queries.push(normalized);
    if (queries.length >= MAX_QUERIES) break;
  }
  return queries;
}

function characterLen(value: string): number { return [...value].length; }

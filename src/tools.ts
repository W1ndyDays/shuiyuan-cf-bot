import { isRecord, truncateChars } from "./core.ts";
import { extractJson } from "./search.ts";

export type ToolRequest = { tool: "image" | "search"; input: string };

// The conversational tool protocol: the model's entire output is one JSON line.
// Anything that does not exactly match the schema is ordinary reply text — a
// partial or malformed object never triggers a tool call.
const TOOL_INPUT_MAX_CHARS = 300;

export function parseToolRequest(text: string): ToolRequest | null {
  const trimmed = text.trim();
  // Models frequently wrap JSON in a fence even when told not to; strip one
  // outer fence before the strict single-object check.
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
  const candidate = (fenced ? fenced[1] : trimmed).trim();
  if (!candidate.startsWith("{")) return null;
  const parsed = extractJson(candidate);
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (record.tool !== "image" && record.tool !== "search") return null;
  if (typeof record.input !== "string") return null;
  const input = truncateChars(record.input.replace(/\s+/g, " ").trim(), TOOL_INPUT_MAX_CHARS);
  if (!input) return null;
  return { tool: record.tool, input };
}

// Detect even malformed tool-shaped JSON so it cannot fall through as a forum
// reply. Valid requests are parsed above; this guard is only a leak-prevention
// boundary for objects that contain a tool field but fail the input schema.
export function isToolLikeOutput(text: string): boolean {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
  const candidate = (fenced ? fenced[1] : trimmed).trim();
  if (!candidate.startsWith("{")) return false;
  const parsed = extractJson(candidate);
  return isRecord(parsed) && Object.prototype.hasOwnProperty.call(parsed, "tool");
}

// Detect a plain-text promise to search again before accepting a refinement
// response. Only tool JSON can execute another search round.
const SEARCH_PROMISE_RE = /(?:再|继续|又)?(?:换(?:个|一?)关键词|换个?词|换角度|换思路)|(?:再|继续)(?:搜索|搜|查|找)(?:一(?:轮|次|下|遍)|搜|查|找)?|(?:先|再)(?:搜|查|找)(?:一下|一轮)?/;
export function isSearchPromise(text: string): boolean {
  return SEARCH_PROMISE_RE.test(text);
}

// Cut a reply at its first search-promise phrase, keeping the informative
// prefix (an informative sentence followed by a "search again" promise
// should keep only the informative part).
// Used when even the forced decision refuses to commit; posting the bare
// promise would repeat the unfulfillable-claim bug. An all-promise reply keeps
// its trimmed original (rare; the caller's guards still apply downstream).
export function stripSearchPromise(text: string): string {
  const before = text.split(SEARCH_PROMISE_RE)[0].trim();
  return before || text.trim();
}

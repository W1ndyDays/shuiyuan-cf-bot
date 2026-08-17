import { errorMessage, json, loadConfig, type Env, type PollResult } from "./core.ts";
import { ReplyCoordinator } from "./coordinator.ts";
import { loadImageConfig } from "./image.ts";
import { runPoll } from "./poll.ts";

export { ReplyCoordinator, runPoll };

export default {
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    let result: PollResult;
    try { result = await runPoll(env); }
    catch (error) { result = { ok: false, error: errorMessage(error) }; }
    if (!result.ok || (result.scanned ?? 0) > 0) console.log(JSON.stringify({ event: "poll_result", ...result }));
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") return health(env);
    return json({ ok: false, error: "not_found" }, 404);
  },
};

function health(env: Env): Response {
  const missing: string[] = [];
  try { loadConfig(env); } catch (error) { missing.push(errorMessage(error)); }
  if (!env.BOT_COORDINATOR) missing.push("BOT_COORDINATOR");
  if (!env.BOT_MEMORY) missing.push("BOT_MEMORY");
  if (!env.DISCOURSE_USER_API_KEY) missing.push("DISCOURSE_USER_API_KEY");
  if (env.DISCOURSE_USER_API_CLIENT_ID_SECONDARY && !env.DISCOURSE_USER_API_KEY_SECONDARY) missing.push("DISCOURSE_USER_API_KEY_SECONDARY");
  if (!env.AI_PROVIDER_API_KEY) missing.push("AI_PROVIDER_API_KEY");
  if (!env.AI_PROVIDER_MODEL?.trim()) missing.push("AI_PROVIDER_MODEL");
  // Image generation is optional: report which provider would serve "画："
  // commands ("workersai" | "openai" | "off" | "invalid") without I/O.
  let imageProvider: string;
  try { imageProvider = loadImageConfig(env)?.kind ?? "off"; }
  catch { imageProvider = "invalid"; }
  return json({ ok: true, ready: missing.length === 0, missing, image_provider: imageProvider }, missing.length === 0 ? 200 : 503);
}

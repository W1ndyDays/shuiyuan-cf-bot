import { HttpError, isRecord, truncateChars, type Env } from "./core.ts";

export const DEFAULT_IMAGE_MODEL = "@cf/black-forest-labs/flux-2-klein-4b";
// Flux prompts are short by nature; the cap only bounds provider payloads and
// prevents a whole topic from being forwarded as a prompt.
export const MAX_IMAGE_PROMPT_CHARS = 300;

export type ImageProviderConfig =
  | { kind: "workersai"; model: string; width: number | null; height: number | null; timeoutMs: number }
  | { kind: "openai"; url: string; model: string; apiKey: string; authHeader: string; authScheme: string; size: string | null; timeoutMs: number };

// An image command is the trigger word immediately followed by the image
// command and a colon (full- or half-width), e.g. "【bot】画：一只猫". Without the
// colon the post stays an ordinary chat post ("【bot】画完了没" must not draw).
export function parseImageCommand(raw: string, triggerWord: string, imageCommand: string): string | null {
  if (!triggerWord || !imageCommand) return null;
  const text = raw.trimStart();
  if (!text.startsWith(triggerWord)) return null;
  const rest = text.slice(triggerWord.length);
  if (!rest.startsWith(imageCommand)) return null;
  const after = rest.slice(imageCommand.length);
  const separator = after.startsWith("：") ? "：" : after.startsWith(":") ? ":" : null;
  if (separator === null) return null;
  const description = after.slice(separator.length).trim();
  return description ? description : null;
}

export function normalizeImagePrompt(description: string): string {
  return truncateChars(description.replace(/\s+/g, " ").trim(), MAX_IMAGE_PROMPT_CHARS);
}

// null means the feature is unavailable (no binding and no custom endpoint);
// misconfiguration throws so the caller can log it once per candidate.
export function loadImageConfig(env: Env): ImageProviderConfig | null {
  const provider = env.BOT_IMAGE_PROVIDER?.trim().toLowerCase() ?? "";
  if (provider === "off" || provider === "disabled") return null;
  const model = env.BOT_IMAGE_MODEL?.trim() || DEFAULT_IMAGE_MODEL;
  if (!/^[A-Za-z0-9@:/._-]{1,120}$/.test(model)) throw new HttpError(503, "invalid_configuration", "BOT_IMAGE_MODEL contains unsupported characters.");
  // Unset defaults to 1024x1024; an explicitly empty value omits the size hint
  // so the provider's own default applies.
  const size = parseImageSize(env.BOT_IMAGE_SIZE === undefined ? "1024x1024" : env.BOT_IMAGE_SIZE);
  const explicit = provider === "workersai" || provider === "cloudflare" ? "workersai" : provider === "openai" || provider === "custom" ? "openai" : provider === "" ? null : undefined;
  if (explicit === undefined) throw new HttpError(503, "invalid_configuration", "BOT_IMAGE_PROVIDER must be workersai, openai, or off.");
  const customUrl = env.BOT_IMAGE_API_URL?.trim() ?? "";
  const kind = explicit ?? (customUrl ? "openai" : "workersai");
  if (kind === "workersai") {
    if (!env.AI) {
      if (explicit === "workersai") throw new HttpError(503, "invalid_configuration", "BOT_IMAGE_PROVIDER=workersai requires the AI binding.");
      return null;
    }
    return { kind, model, width: size?.width ?? null, height: size?.height ?? null, timeoutMs: boundedPositive(env.BOT_IMAGE_TIMEOUT_MS, "BOT_IMAGE_TIMEOUT_MS", 120000, 300000) };
  }
  const apiKey = env.BOT_IMAGE_API_KEY?.trim();
  if (!customUrl) throw new HttpError(503, "invalid_configuration", "BOT_IMAGE_API_URL is required for a custom image provider.");
  if (!apiKey) throw new HttpError(503, "invalid_configuration", "BOT_IMAGE_API_KEY is required for a custom image provider.");
  let parsed: URL;
  try { parsed = new URL(customUrl); } catch { throw new HttpError(503, "invalid_configuration", "BOT_IMAGE_API_URL is invalid."); }
  if (!["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password) throw new HttpError(503, "invalid_configuration", "BOT_IMAGE_API_URL is unsafe.");
  return {
    kind, url: customUrl, model, apiKey,
    authHeader: env.BOT_IMAGE_AUTH_HEADER?.trim() || "Authorization",
    authScheme: env.BOT_IMAGE_AUTH_SCHEME === undefined ? "Bearer" : env.BOT_IMAGE_AUTH_SCHEME.trim(),
    size: size ? `${size.width}x${size.height}` : null,
    timeoutMs: boundedPositive(env.BOT_IMAGE_TIMEOUT_MS, "BOT_IMAGE_TIMEOUT_MS", 120000, 300000),
  };
}

function parseImageSize(value: string | undefined): { width: number; height: number } | null {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) return null;
  const match = /^(\d{2,5})x(\d{2,5})$/.exec(trimmed);
  if (!match) throw new HttpError(503, "invalid_configuration", "BOT_IMAGE_SIZE must look like 1024x1024.");
  const width = Number(match[1]), height = Number(match[2]);
  if (width < 64 || height < 64 || width > 4096 || height > 4096) throw new HttpError(503, "invalid_configuration", "BOT_IMAGE_SIZE dimensions must be between 64 and 4096.");
  return { width, height };
}
function boundedPositive(value: string | undefined, name: string, fallback: number, max: number): number {
  if (value === undefined || !value.trim()) return fallback;
  if (!/^[1-9]\d*$/.test(value.trim())) throw new HttpError(503, "invalid_configuration", `${name} must be a positive integer.`);
  return Math.min(Number(value.trim()), max);
}

export type GeneratedImage = { bytes: Uint8Array; mime: string };

export async function generateImage(env: Env, config: ImageProviderConfig, prompt: string): Promise<GeneratedImage> {
  const bytes = config.kind === "workersai" ? await runWorkersAi(env, config, prompt) : await runOpenAiCompatible(config, prompt);
  const mime = sniffImageMime(bytes);
  if (!mime) throw new HttpError(422, "image_invalid_output", "The image provider returned bytes that are not a recognized image format.");
  return { bytes, mime };
}

// FLUX models on Workers AI take multipart form fields (prompt, width, height)
// and resolve to { image: <base64> }. Older shapes (a raw Response or byte
// array) are accepted defensively so switching BOT_IMAGE_MODEL cannot break parsing.
// The AI binding exposes no abort handle, so the timeout is a race: the losing
// call keeps running in the background, but this candidate releases its lease
// and enters backoff immediately instead of stalling until the lease expires.
async function runWorkersAi(env: Env, config: Extract<ImageProviderConfig, { kind: "workersai" }>, prompt: string): Promise<Uint8Array> {
  if (!env.AI) throw new HttpError(503, "image_provider_unavailable", "The Workers AI binding is not configured.");
  const form = new FormData();
  form.append("prompt", prompt);
  if (config.width !== null) form.append("width", String(config.width));
  if (config.height !== null) form.append("height", String(config.height));
  const formResponse = new Response(form);
  let result: unknown;
  // The timer must clear once the race settles, otherwise every successful
  // generation leaves a dangling timeout handle keeping the invocation alive.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    result = await Promise.race([
      env.AI.run(config.model, {
        multipart: { body: formResponse.body!, contentType: formResponse.headers.get("content-type") ?? undefined },
      }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new HttpError(504, "image_provider_timeout")), config.timeoutMs); }),
    ]);
  } catch (error) {
    // A timeout (HttpError 504 image_provider_timeout) must keep its code so
    // the poll path can distinguish "notify the user" from generic failures.
    throw error instanceof HttpError ? error : new HttpError(502, "image_provider_error", error instanceof Error ? error.message : String(error));
  } finally {
    if (timer) clearTimeout(timer);
  }
  return imageBytesFrom(result);
}

// OpenAI-compatible /v1/images/generations shape: { data: [{ b64_json | url }] }.
async function runOpenAiCompatible(config: Extract<ImageProviderConfig, { kind: "openai" }>, prompt: string): Promise<Uint8Array> {
  const headers = new Headers({ "Content-Type": "application/json" });
  headers.set(config.authHeader, config.authScheme ? `${config.authScheme} ${config.apiKey}` : config.apiKey);
  const body = JSON.stringify({ model: config.model, prompt, n: 1, ...(config.size ? { size: config.size } : {}) });
  let response: Response;
  try { response = await fetchWithTimeout(config.url, { method: "POST", headers, body }, config.timeoutMs); }
  catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw new HttpError(504, "image_provider_timeout");
    throw new HttpError(502, "image_provider_unreachable", error instanceof Error ? error.message : String(error));
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const retryAfter = response.headers.get("retry-after");
    throw new HttpError(response.status, "image_provider_error", isRecord(data) ? data : undefined, retryAfter ? { "Retry-After": retryAfter } : undefined);
  }
  const item = isRecord(data) && Array.isArray(data.data) && isRecord(data.data[0]) ? data.data[0] : null;
  if (!item) throw new HttpError(422, "image_invalid_output", "The image provider returned no image entry.");
  if (typeof item.b64_json === "string" && item.b64_json) return decodeBase64(item.b64_json);
  if (typeof item.url === "string" && item.url) return fetchImageBytes(item.url, config.timeoutMs);
  throw new HttpError(422, "image_invalid_output", "The image provider returned neither b64_json nor url.");
}

async function fetchImageBytes(imageUrl: string, timeoutMs: number = 60000): Promise<Uint8Array> {
  let parsed: URL;
  try { parsed = new URL(imageUrl); } catch { throw new HttpError(422, "image_invalid_output", "The image provider returned an invalid image url."); }
  if (!["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password) throw new HttpError(422, "image_invalid_output", "The image provider returned an unsafe image url.");
  let response: Response;
  try { response = await fetchWithTimeout(imageUrl, {}, timeoutMs); }
  catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw new HttpError(504, "image_provider_timeout");
    throw new HttpError(502, "image_fetch_failed", error instanceof Error ? error.message : String(error));
  }
  if (!response.ok) throw new HttpError(response.status, "image_fetch_failed");
  return imageBytesFrom(response);
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try { return await fetch(url, { ...init, signal: controller.signal }); }
  finally { clearTimeout(timer); }
}

async function imageBytesFrom(result: unknown): Promise<Uint8Array> {
  if (result instanceof Response) return new Uint8Array(await result.arrayBuffer());
  if (result instanceof ReadableStream) return new Uint8Array(await new Response(result).arrayBuffer());
  if (result instanceof ArrayBuffer) return new Uint8Array(result);
  if (result instanceof Uint8Array) return result;
  if (isRecord(result)) {
    const image: unknown = result.image;
    if (typeof image === "string" && image) return decodeBase64(image);
    if (image instanceof ArrayBuffer) return new Uint8Array(image);
    if (image instanceof Uint8Array) return image;
  }
  throw new HttpError(422, "image_invalid_output", "Unexpected image provider output.");
}

function decodeBase64(value: string): Uint8Array {
  try { return Uint8Array.from(atob(value), (char) => char.charCodeAt(0)); }
  catch { throw new HttpError(422, "image_invalid_output", "The image provider returned invalid base64 data."); }
}

// Trust the bytes, not the provider's content-type claim, so the Discourse
// upload is always labeled with the real format.
export function sniffImageMime(bytes: Uint8Array): string | null {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  if (bytes.length >= 3 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif";
  return null;
}

export function imageFilename(mime: string): string {
  return mime === "image/jpeg" ? "image.jpg" : mime === "image/webp" ? "image.webp" : mime === "image/gif" ? "image.gif" : "image.png";
}

// Definitive (resolve and stop) = the provider or the upload endpoint rejected
// the request for semantic reasons; retrying the same prompt cannot succeed.
// Network, timeout, 429, and 5xx failures stay retryable with backoff.
export function isDefinitiveImageFailure(error: unknown): boolean {
  return error instanceof HttpError && error.status >= 400 && error.status < 500 && error.status !== 429;
}

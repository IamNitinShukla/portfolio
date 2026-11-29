import { NextRequest } from "next/server";
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 30;

// Distributed sliding-window rate limiters & concurrency lock per client IP via Upstash Redis
let sharedRedis: Redis | null = null;
let minuteLimiter: Ratelimit | null = null;
let hourLimiter: Ratelimit | null = null;
let lastConfiguredUrl = "";
let lastConfiguredToken = "";
let lastMinuteLimit = 0;
let lastHourLimit = 0;

interface UpstashContext {
  redis: Redis;
  minuteLimiter: Ratelimit;
  hourLimiter: Ratelimit;
}

function getUpstashContext(minuteLimit: number, hourLimit: number): UpstashContext | null {
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();

  if (!url || !token) {
    return null;
  }

  if (
    !sharedRedis ||
    !minuteLimiter ||
    !hourLimiter ||
    url !== lastConfiguredUrl ||
    token !== lastConfiguredToken ||
    minuteLimit !== lastMinuteLimit ||
    hourLimit !== lastHourLimit
  ) {
    sharedRedis = new Redis({
      url,
      token,
      retry: false,
      signal: () => AbortSignal.timeout(3000),
    });

    minuteLimiter = new Ratelimit({
      redis: sharedRedis,
      limiter: Ratelimit.slidingWindow(minuteLimit, "60 s"),
      analytics: false,
      prefix: "ratelimit:stt:minute",
    });

    hourLimiter = new Ratelimit({
      redis: sharedRedis,
      limiter: Ratelimit.slidingWindow(hourLimit, "60 m"),
      analytics: false,
      prefix: "ratelimit:stt:hour",
    });

    lastConfiguredUrl = url;
    lastConfiguredToken = token;
    lastMinuteLimit = minuteLimit;
    lastHourLimit = hourLimit;
  }

  return { redis: sharedRedis, minuteLimiter, hourLimiter };
}

const RELEASE_LOCK_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

async function acquireConcurrencyLock(
  redis: Redis,
  ip: string,
  lockToken: string,
  maxConcurrency: number
): Promise<string | null> {
  // Must safely exceed Vercel's maximum execution duration (maxDuration = 30s) so the lock
  // never expires prematurely while a legitimate transcription request is still processing.
  const ttlSec = 45;
  for (let slot = 1; slot <= maxConcurrency; slot++) {
    const key = maxConcurrency === 1 ? `lock:stt:concurrency:${ip}` : `lock:stt:concurrency:${ip}:${slot}`;
    const acquired = await redis.set(key, lockToken, { nx: true, ex: ttlSec });
    if (acquired === "OK") {
      return key;
    }
  }
  return null;
}

async function releaseConcurrencyLock(redis: Redis, lockKey: string, lockToken: string): Promise<void> {
  try {
    await redis.eval(RELEASE_LOCK_LUA, [lockKey], [lockToken]);
  } catch {
    // Non-fatal, lock auto-expires after ttlSec
  }
}

/**
 * Safely parses and bounds a numeric rate-limit or cooldown environment variable.
 * Falls back to defaultValue on missing, empty, NaN, non-finite, negative, or zero values.
 * Clamps valid positive values strictly between minValue and maxValue.
 */
function resolveLimit(raw: string | undefined, defaultValue: number, minValue: number, maxValue: number): number {
  if (!raw || typeof raw !== "string") return defaultValue;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) return defaultValue;
  return Math.min(Math.max(Math.floor(parsed), minValue), maxValue);
}

/**
 * Resolves a trusted client IP in the Vercel hosting environment.
 * In Vercel production, strictly requires the edge-injected x-vercel-forwarded-for header.
 * Rejects untrusted/spoofable headers. In development or test environments,
 * falls back to x-real-ip, req.ip, loopback, or test headers.
 */
function getTrustedClientIp(req: NextRequest): string | null {
  // 1. Vercel edge proxy trusted header (set by Vercel edge network from direct socket)
  const vercelForwardedFor = req.headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim();
  if (vercelForwardedFor) return vercelForwardedFor;

  // 2. In non-production or non-Vercel local test environments only, allow fallbacks
  if (process.env.NODE_ENV !== "production" || process.env.VERCEL !== "1") {
    const realIp = req.headers.get("x-real-ip")?.trim();
    if (realIp) return realIp;

    if (req.ip && typeof req.ip === "string" && req.ip.trim()) {
      return req.ip.trim();
    }

    const host = req.headers.get("host") || "";
    if (host.includes("localhost") || host.includes("127.0.0.1") || host.includes("[::1]")) {
      return "127.0.0.1";
    }
    const testIp = req.headers.get("x-test-client-ip")?.trim();
    if (testIp) return testIp;
  }

  return null;
}

/**
 * Safely parses and bounds a timeout environment variable.
 * Falls back to defaultMs on missing, empty, NaN, non-finite, negative, or zero values.
 * Clamps valid positive values strictly between minMs and maxMs.
 */
function resolveTimeout(raw: string | undefined, defaultMs: number, minMs: number, maxMs: number): number {
  if (!raw || typeof raw !== "string") return defaultMs;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) return defaultMs;
  return Math.min(Math.max(Math.floor(parsed), minMs), maxMs);
}

/**
 * Sanitizes structured error identifiers (status, reason, retry-after).
 * Permits only safe alphanumeric and underscore/hyphen characters.
 */
function sanitizeIdentifier(val: unknown, maxLen = 50): string {
  if (typeof val !== "string") return "";
  return val
    .replace(/[^A-Za-z0-9_.-]/g, "")
    .slice(0, maxLen);
}

/**
 * Sanitizes external error messages to prevent credential, audio, or injection exposure.
 */
function sanitizeErrorMessage(msg: unknown): string {
  if (typeof msg !== "string") return "";
  return msg
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[^\x20-\x7E]/g, "")
    .replace(/AIza[0-9A-Za-z-_]{35}/g, "[REDACTED]")
    .replace(/(key|token|auth|password|secret)=[^\s&]+/gi, "$1=[REDACTED]")
    .slice(0, 150)
    .trim();
}

const MAX_AUDIO_BYTES = 3 * 1024 * 1024;
const MAX_JSON_BYTES = Math.ceil(MAX_AUDIO_BYTES / 3) * 4 + 1024;
const audioTypes = ["audio/webm", "audio/mp4", "audio/ogg", "audio/wav", "audio/aac"];

function hasAudioHeader(audio: Buffer, type: string) {
  switch (type) {
    case "audio/webm": return audio.readUInt32BE(0) === 0x1a45dfa3;
    case "audio/mp4": return audio.toString("ascii", 4, 8) === "ftyp";
    case "audio/ogg": return audio.toString("ascii", 0, 4) === "OggS";
    case "audio/wav": return audio.toString("ascii", 0, 4) === "RIFF" && audio.toString("ascii", 8, 12) === "WAVE";
    case "audio/aac": return audio[0] === 0xff && (audio[1] & 0xf6) === 0xf0;
    default: return false;
  }
}

interface GeminiErrorDetail {
  reason?: string;
  retryDelay?: string | { seconds?: number | string; nanos?: number };
  metadata?: Record<string, string>;
  quotaMetric?: string;
  quotaId?: string;
  violations?: Array<{ quotaMetric?: string; quotaId?: string; description?: string; subject?: string }>;
  [key: string]: unknown;
}

interface GeminiErrorBody {
  error?: {
    code?: number;
    message?: string;
    status?: string;
    details?: GeminiErrorDetail[];
  };
}

/**
 * Maximum supported TTL in Redis / Upstash Redis for SET EX / EXPIRE.
 * Redis uses a signed 32-bit integer for expiration seconds (2^31 - 1 = 2,147,483,647 seconds, ~68.1 years).
 * Values exceeding this limit cause Redis to reject commands with an invalid expire time error.
 *
 * POLICY FOR PROVIDER RETRY-AFTER:
 * 1. Valid provider retry times are NEVER shortened by arbitrary caps (e.g. 1 hour or 7 days).
 *    Legitimate multi-day, multi-week, or monthly quotas (e.g. 30 days) are respected verbatim.
 * 2. Provider retry durations up to MAX_REDIS_TTL_SEC are accepted verbatim in both Redis and response headers.
 * 3. Extreme values exceeding MAX_REDIS_TTL_SEC (e.g. corrupted timestamps or astronomical dates)
 *    are clamped to MAX_REDIS_TTL_SEC to avoid Redis command rejection, ensuring fail-closed protection.
 * 4. Values in the past or non-positive are clamped to a minimum of 1 second.
 * 5. If the provider supplies no valid retry time, the configured default fallback is used.
 */
const MAX_REDIS_TTL_SEC = 2147483647;

/**
 * Parses a Retry-After header, supporting numeric seconds and HTTP-date formats (RFC 7231 / RFC 9110).
 */
function parseRetryAfterHeader(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  if (!trimmed) return null;

  // 1. Numeric seconds
  if (/^\d+$/.test(trimmed)) {
    const numeric = parseInt(trimmed, 10);
    if (Number.isFinite(numeric) && numeric > 0) {
      return Math.min(numeric, MAX_REDIS_TTL_SEC);
    }
  }

  // 2. HTTP-date format (e.g. "Wed, 21 Oct 2026 07:28:00 GMT")
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const diffSec = Math.ceil((parsedDate - Date.now()) / 1000);
    if (diffSec > 0) {
      return Math.min(diffSec, MAX_REDIS_TTL_SEC);
    }
    return 1;
  }

  return null;
}

/**
 * Parses Google's structured retryDelay duration from error details.
 */
function parseGoogleRetryDelay(errorBody: GeminiErrorBody | null): number | null {
  if (!errorBody || !errorBody.error || !Array.isArray(errorBody.error.details)) return null;

  for (const detail of errorBody.error.details) {
    if (!detail || typeof detail !== "object") continue;

    if (typeof detail.retryDelay === "string") {
      const sec = parseFloat(detail.retryDelay.replace(/s$/i, ""));
      if (Number.isFinite(sec) && sec > 0) {
        return Math.min(Math.ceil(sec), MAX_REDIS_TTL_SEC);
      }
    } else if (detail.retryDelay && typeof detail.retryDelay === "object") {
      const secVal = (detail.retryDelay as { seconds?: number | string }).seconds;
      const sec = Number(secVal);
      if (Number.isFinite(sec) && sec > 0) {
        return Math.min(Math.ceil(sec), MAX_REDIS_TTL_SEC);
      }
    }
  }

  return null;
}

/**
 * Resolves effective retry duration:
 * Prefers valid provider retry time (header or retryDelay).
 * Never shortens valid provider retry time with an arbitrary 1-hour cap.
 * Falls back to fallbackCooldownSec only when provider supplies no valid retry time.
 */
function resolveRetryAfterSec(
  res: Response,
  errorBody: GeminiErrorBody | null,
  fallbackCooldownSec: number
): { retryAfterSec: number; fromProvider: boolean } {
  const fromHeader = parseRetryAfterHeader(res.headers.get("retry-after"));
  if (fromHeader !== null) {
    return { retryAfterSec: Math.max(1, fromHeader), fromProvider: true };
  }

  const fromDetails = parseGoogleRetryDelay(errorBody);
  if (fromDetails !== null) {
    return { retryAfterSec: Math.max(1, fromDetails), fromProvider: true };
  }

  return { retryAfterSec: fallbackCooldownSec, fromProvider: false };
}

/**
 * Distinguishes clearly model-specific quota exhaustion from project-wide or daily quota exhaustion.
 * Prefers structured Gemini error details: quota metadata, quota metric, quota identifier, violations, and reason.
 * Does NOT rely on unstructured error message heuristics.
 * If classification is ambiguous or contains project/daily indicators, returns false (activating shared project cooldown).
 */
function isClearlyModelSpecificQuota(errorBody: GeminiErrorBody | null): boolean {
  if (!errorBody || !errorBody.error || !Array.isArray(errorBody.error.details) || errorBody.error.details.length === 0) {
    return false; // Ambiguous: treat as project-wide
  }

  let hasModelIndicator = false;
  let hasProjectOrDailyIndicator = false;

  for (const detail of errorBody.error.details) {
    if (!detail || typeof detail !== "object") continue;

    const tokens: string[] = [];
    if (detail.metadata && typeof detail.metadata === "object") {
      for (const [k, v] of Object.entries(detail.metadata)) {
        if (typeof v === "string") tokens.push(`${k}:${v}`);
      }
    }
    if (typeof detail.quotaMetric === "string") tokens.push(detail.quotaMetric);
    if (typeof detail.quotaId === "string") tokens.push(detail.quotaId);

    if (Array.isArray(detail.violations)) {
      for (const v of detail.violations) {
        if (v && typeof v === "object") {
          if (typeof v.quotaMetric === "string") tokens.push(v.quotaMetric);
          if (typeof v.quotaId === "string") tokens.push(v.quotaId);
          if (typeof v.description === "string") tokens.push(v.description);
        }
      }
    }

    for (const t of tokens) {
      if (/project|daily|per[_-]?day|consumer|freetier|free_tier/i.test(t)) {
        hasProjectOrDailyIndicator = true;
      }
      if (/per[_-]?model|model[_-]?(?:limit|quota|metric)/i.test(t)) {
        hasModelIndicator = true;
      }
    }
  }

  return hasModelIndicator && !hasProjectOrDailyIndicator;
}

export async function POST(req: NextRequest) {
  const started = Date.now();
  const reqId = req.headers.get("x-friday-correlation-id") || ("stt_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6));
  let model: string | null = null;
  let mimeType = "";
  let bytes = 0;
  let clientRateLimitHeaders: Record<string, string> | undefined;

  function log(status: number, returned = false, detail = "") {
    console.info(`[Friday Transcribe] [reqId: ${reqId}]`, {
      model, status, durationMs: Date.now() - started,
      mimeType, audioBytes: bytes, transcriptReturned: returned,
      detail: detail || undefined,
    });
  }
  function failure(status: number, code: string, error: string, detail = "", extraHeaders?: Record<string, string>) {
    log(status, false, detail || error);
    const combinedHeaders = {
      ...(clientRateLimitHeaders || {}),
      ...(extraHeaders || {}),
    };
    return Response.json({ code, error, reqId }, { status, headers: Object.keys(combinedHeaders).length > 0 ? combinedHeaders : undefined });
  }

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return failure(503, "stt_unavailable", "Voice transcription is unavailable.");

  // 1. Establish verified client IP
  const ip = getTrustedClientIp(req);
  if (!ip) {
    return failure(400, "untrusted_client", "Unable to establish verified client identity.");
  }

  // 2. Resolve configured rate limits and boundaries
  const limitPerMinute = resolveLimit(process.env.STT_RATE_LIMIT_PER_MINUTE, 5, 1, 60);
  const limitPerHour = resolveLimit(process.env.STT_RATE_LIMIT_PER_HOUR, 30, 1, 1000);
  const maxConcurrency = resolveLimit(process.env.STT_CONCURRENCY_PER_IP, 1, 1, 10);
  const defaultCooldownSec = resolveLimit(process.env.STT_GEMINI_COOLDOWN_SECONDS, 60, 5, 3600);

  // 3. Distributed Upstash Redis context (Fail-Closed)
  const upstash = getUpstashContext(limitPerMinute, limitPerHour);
  if (!upstash) {
    log(503, false, "Upstash Redis credentials are not configured on server (failing closed)");
    return failure(503, "rate_limiter_unavailable", "Voice transcription service rate limiting is unavailable.");
  }

  // 4. Acquire distributed concurrency lock (per-IP, atomic, with safe expiration)
  let acquiredLockKey: string | null = null;
  try {
    acquiredLockKey = await acquireConcurrencyLock(upstash.redis, ip, reqId, maxConcurrency);
  } catch (err: unknown) {
    const errMessage = err instanceof Error ? err.message : "Service error";
    log(503, false, `Upstash concurrency lock failure: ${errMessage} (failing closed)`);
    return failure(503, "rate_limiter_unavailable", "Voice transcription service rate limiting is unavailable.");
  }

  if (!acquiredLockKey) {
    const rateLimitHeaders: Record<string, string> = {
      "Retry-After": "2",
      "X-RateLimit-Limit": limitPerMinute.toString(),
      "X-RateLimit-Remaining": "0",
    };
    return failure(
      429,
      "rate_limited",
      "A voice transcription is already in progress for this client. Please wait a moment.",
      `Concurrency limit reached for IP: ${ip}`,
      rateLimitHeaders
    );
  }

  try {
    // 5. Distributed sliding-window rate limiting: Minute and Hour (atomic)
    let minuteResult;
    let hourResult;
    try {
      [minuteResult, hourResult] = await Promise.all([
        upstash.minuteLimiter.limit(ip),
        upstash.hourLimiter.limit(ip),
      ]);
    } catch (err: unknown) {
      const errMessage = err instanceof Error ? err.message : "Service error";
      log(503, false, `Upstash rate limiter execution failure: ${errMessage} (failing closed)`);
      return failure(503, "rate_limiter_unavailable", "Voice transcription service rate limiting is unavailable.");
    }

    const effectiveMinuteLimit = typeof minuteResult.limit === "number" && minuteResult.limit > 0 ? minuteResult.limit : limitPerMinute;
    const effectiveHourLimit = typeof hourResult.limit === "number" && hourResult.limit > 0 ? hourResult.limit : limitPerHour;

    if (!minuteResult.success) {
      const resetSec = Math.max(1, Math.ceil((minuteResult.reset - Date.now()) / 1000));
      const rateLimitHeaders: Record<string, string> = {
        "Retry-After": resetSec.toString(),
        "X-RateLimit-Limit": effectiveMinuteLimit.toString(),
        "X-RateLimit-Limit-Minute": effectiveMinuteLimit.toString(),
        "X-RateLimit-Limit-Hour": effectiveHourLimit.toString(),
        "X-RateLimit-Remaining": Math.max(0, minuteResult.remaining).toString(),
        "X-RateLimit-Reset": Math.ceil(minuteResult.reset / 1000).toString(),
      };
      return failure(429, "rate_limited", "Too many recordings. Try again in a minute.", `Rate limit exceeded for IP: ${ip} (per-minute)`, rateLimitHeaders);
    }

    if (!hourResult.success) {
      const resetSec = Math.max(1, Math.ceil((hourResult.reset - Date.now()) / 1000));
      const rateLimitHeaders: Record<string, string> = {
        "Retry-After": resetSec.toString(),
        "X-RateLimit-Limit": effectiveHourLimit.toString(),
        "X-RateLimit-Limit-Minute": effectiveMinuteLimit.toString(),
        "X-RateLimit-Limit-Hour": effectiveHourLimit.toString(),
        "X-RateLimit-Remaining": Math.max(0, hourResult.remaining).toString(),
        "X-RateLimit-Reset": Math.ceil(hourResult.reset / 1000).toString(),
      };
      return failure(429, "rate_limited", "Hourly recording limit reached. Please try again later.", `Rate limit exceeded for IP: ${ip} (hourly)`, rateLimitHeaders);
    }

    clientRateLimitHeaders = {
      "X-RateLimit-Limit": effectiveMinuteLimit.toString(),
      "X-RateLimit-Limit-Minute": effectiveMinuteLimit.toString(),
      "X-RateLimit-Limit-Hour": effectiveHourLimit.toString(),
      "X-RateLimit-Remaining": Math.max(0, Math.min(minuteResult.remaining, hourResult.remaining)).toString(),
      "X-RateLimit-Remaining-Minute": Math.max(0, minuteResult.remaining).toString(),
      "X-RateLimit-Remaining-Hour": Math.max(0, hourResult.remaining).toString(),
      "X-RateLimit-Reset": Math.ceil(minuteResult.reset / 1000).toString(),
    };

    const type = req.headers.get("content-type")?.split(";")[0].toLowerCase().trim();
    const json = type === "application/json";
    if (!json && !audioTypes.includes(type || "")) return failure(415, "unsupported_audio", "Unsupported audio format.");
    const limit = json ? MAX_JSON_BYTES : MAX_AUDIO_BYTES;
    if (Number(req.headers.get("content-length")) > limit) return failure(413, "too_large", "Recording is too large.");
    let audio: Buffer;
    try {
      const reader = req.body?.getReader();
      if (!reader) throw new Error();
      const chunks: Uint8Array[] = [];
      let received = 0;
      for (; ;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.length;
        if (received > limit) {
          await reader.cancel();
          return failure(413, "too_large", "Recording is too large.");
        }
        chunks.push(value);
      }
      audio = Buffer.concat(chunks);
      if (json) {
        const body = JSON.parse(audio.toString("utf8"));
        const encoded = body.audio?.replace(/^data:audio\/[^,]+;base64,/, "");
        if (!encoded || encoded.length % 4 || /[^A-Za-z0-9+/=]/.test(encoded)) throw new Error();
        const claimedType = (body.mimeType ?? "audio/webm").split(";")[0].trim().toLowerCase();
        if (!audioTypes.includes(claimedType)) return failure(415, "unsupported_audio", "Unsupported audio format.");
        mimeType = claimedType;
        audio = Buffer.from(encoded, "base64");
      } else {
        mimeType = type!;
      }
    } catch {
      return failure(400, "invalid_audio", "Invalid recording payload.");
    }
    bytes = audio.length;
    if (bytes < 64) return failure(400, "invalid_audio", "Recording is empty or incomplete.");
    if (bytes > MAX_AUDIO_BYTES) return failure(413, "too_large", "Recording is too large.");
    if (!hasAudioHeader(audio, mimeType)) return failure(400, "invalid_audio", "Recording does not match its audio format.");

    // 7. Check shared Upstash Redis project cooldown before calling Gemini
    const projectCooldownKey = "cooldown:stt:gemini:project";
    let isProjectCooldown = false;
    let cooldownTtlSec = defaultCooldownSec;
    try {
      const [cooldownVal, ttl] = await Promise.all([
        upstash.redis.get<string>(projectCooldownKey),
        upstash.redis.ttl(projectCooldownKey),
      ]);
      if (cooldownVal) {
        isProjectCooldown = true;
        cooldownTtlSec = typeof ttl === "number" && ttl > 0 ? ttl : defaultCooldownSec;
      }
    } catch (err: unknown) {
      const errMessage = err instanceof Error ? err.message : "Service error";
      log(503, false, `Upstash Redis project cooldown lookup failure: ${errMessage} (failing closed)`);
      return failure(503, "rate_limiter_unavailable", "Voice transcription service rate limiting is unavailable.");
    }

    if (isProjectCooldown) {
      const cooldownHeaders: Record<string, string> = {
        ...(clientRateLimitHeaders || {}),
        "Retry-After": cooldownTtlSec.toString(),
        "X-RateLimit-Remaining": "0",
      };
      return failure(
        429,
        "quota_exhausted",
        "Voice transcription is temporarily paused due to upstream quota limits. Please retry in a moment.",
        `Gemini project-level cooldown active (${cooldownTtlSec}s remaining)`,
        cooldownHeaders
      );
    }

    // 8. Gemini candidate models and fallback execution
    const candidateModels = Array.from(
      new Set(
        [
          process.env.GEMINI_TRANSCRIBE_MODEL?.trim(),
          "gemini-3.5-transcribe",
          "gemini-3.8-flash",
          "gemini-flash-latest",
        ].filter((name): name is string => Boolean(name))
      )
    );

    const base64Audio = audio.toString("base64");
    const OVERALL_DEADLINE_MS = resolveTimeout(process.env.STT_OVERALL_TIMEOUT_MS, 24000, 1000, 28000);
    const CANDIDATE_TIMEOUT_MS = resolveTimeout(process.env.STT_CANDIDATE_TIMEOUT_MS, 10000, 500, 15000);
    const overallDeadline = AbortSignal.timeout(OVERALL_DEADLINE_MS);
    const geminiBaseUrl = process.env.GEMINI_API_BASE_URL?.trim() || "https://generativelanguage.googleapis.com";

    let lastCandidateError = "";

    for (const candidate of candidateModels) {
      if (req.signal.aborted) return failure(499, "cancelled", "Recording cancelled.");
      if (overallDeadline.aborted) return failure(504, "timeout", "Transcription timed out.");

      model = candidate;

      // Skip candidate if under model-specific cooldown
      const modelCooldownKey = `cooldown:stt:gemini:model:${model}`;
      try {
        const modelInCooldown = await upstash.redis.get<string>(modelCooldownKey);
        if (modelInCooldown) {
          log(429, false, `Candidate ${model} is in model cooldown, skipping`);
          continue;
        }
      } catch (err: unknown) {
        const errMessage = err instanceof Error ? err.message : "Service error";
        log(503, false, `Upstash Redis model cooldown lookup failure for ${model}: ${errMessage} (failing closed)`);
        return failure(503, "rate_limiter_unavailable", "Voice transcription service rate limiting is unavailable.");
      }

      const candidateDeadline = AbortSignal.timeout(CANDIDATE_TIMEOUT_MS);
      const candidateSignal = AbortSignal.any([req.signal, overallDeadline, candidateDeadline]);

      try {
        // Note: gemini-3.5-transcribe does not accept systemInstruction ("Developer instruction is not enabled").
        // Supplying the audio inlineData with prompt in contents ensures broad cross-model compatibility.
        const requestPayload = {
          contents: [
            {
              parts: [
                { inlineData: { mimeType, data: base64Audio } },
                { text: "Transcribe the spoken words in this audio verbatim. If silence or no speech, return an empty string or [silence]." },
              ],
            },
          ],
          generationConfig: { temperature: 0, maxOutputTokens: 512 },
        };

        const res = await fetch(
          `${geminiBaseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
            body: JSON.stringify(requestPayload),
            signal: candidateSignal,
            cache: "no-store",
          }
        );

        if (!res.ok) {
          let errorBody: GeminiErrorBody | null = null;

          try {
            errorBody = await res.json();
          } catch {
            // If non-JSON or body stream cannot be parsed, safely ignore
          }

          const errStatus = sanitizeIdentifier(errorBody?.error?.status, 50);
          const errReason = sanitizeIdentifier(errorBody?.error?.details?.find((d) => d && typeof d.reason === "string")?.reason, 50);
          const errMessage = sanitizeErrorMessage(errorBody?.error?.message);
          const retryAfter = sanitizeIdentifier(res.headers.get("retry-after")?.trim(), 10);

          const errorDetails = [
            errStatus || `HTTP_${res.status}`,
            errReason ? `reason: ${errReason}` : null,
            retryAfter ? `retryAfter: ${retryAfter}s` : null,
            errMessage ? `msg: ${errMessage}` : null,
          ].filter(Boolean).join(" | ");

          lastCandidateError = `HTTP ${res.status} from ${model} (${errorDetails || "No details"})`;

          if (res.status === 400) {
            if (errorBody?.error?.details?.some((item) => item?.reason === "API_KEY_INVALID")) {
              return failure(400, "stt_credentials", "The transcription service rejected its server credentials.");
            }
            log(400, false, `Candidate ${model} rejected request: ${errorDetails || "Bad Request"}`);
            continue;
          }

          if (res.status === 401 || res.status === 403) {
            return failure(res.status, "stt_credentials", "The transcription service rejected its server credentials.");
          }

          if (res.status === 404 || res.status === 503) {
            log(res.status, false, `Candidate ${model} returned ${res.status}: ${errorDetails || "failing over"}`);
            continue;
          }

          if (res.status === 429) {
            const { retryAfterSec } = resolveRetryAfterSec(res, errorBody, defaultCooldownSec);
            const isModelSpecific = isClearlyModelSpecificQuota(errorBody);

            if (isModelSpecific) {
              try {
                await upstash.redis.set(`cooldown:stt:gemini:model:${model}`, "1", { ex: retryAfterSec });
              } catch (err: unknown) {
                const errMessage = err instanceof Error ? err.message : "Service error";
                log(503, false, `Upstash Redis model cooldown write failure for ${model}: ${errMessage} (failing closed)`);
                return failure(503, "rate_limiter_unavailable", "Voice transcription service rate limiting is unavailable.");
              }
              log(429, false, `Candidate ${model} hit model rate limit (${retryAfterSec}s cooldown): ${errorDetails || "failing over"}`);
              continue; // Attempt fallback candidate!
            } else {
              // Project-wide, daily, or ambiguous quota exhaustion: activate shared cooldown and do not rotate models
              try {
                await upstash.redis.set(projectCooldownKey, "1", { ex: retryAfterSec });
              } catch (err: unknown) {
                const errMessage = err instanceof Error ? err.message : "Service error";
                log(503, false, `Upstash Redis project cooldown write failure: ${errMessage} (failing closed)`);
                return failure(503, "rate_limiter_unavailable", "Voice transcription service rate limiting is unavailable.");
              }
              log(429, false, `Project-wide or ambiguous Gemini quota exhaustion on ${model} (${retryAfterSec}s cooldown): ${errorDetails || "quota_exhausted"}`);
              const quotaHeaders: Record<string, string> = {
                ...(clientRateLimitHeaders || {}),
                "Retry-After": retryAfterSec.toString(),
                "X-RateLimit-Remaining": "0",
              };
              return failure(
                429,
                "quota_exhausted",
                "Voice transcription is temporarily paused due to upstream quota limits. Please retry in a moment.",
                `Upstream Gemini quota exhausted (${retryAfterSec}s cooldown)`,
                quotaHeaders
              );
            }
          }

          log(res.status, false, `Candidate ${model} failed with ${res.status}: ${errorDetails}`);
          continue;
        }

        const data = await res.json();
        const candidateResult = data.candidates?.[0];
        const parts = candidateResult?.content?.parts ?? [];
        const transcript = parts
          .filter((part: { thought?: boolean }) => !part.thought)
          .map((part: { text?: string }) => part.text || "")
          .join("")
          .trim()
          .replace(/^["']|["']$/g, "")
          .trim();

        if (!transcript || /^(?:\[(silence|noise|inaudible)\]|none|empty)$/i.test(transcript)) {
          return failure(422, "no_speech", "No speech was recognized.");
        }

        log(200, true);
        return Response.json(
          { transcript, model, reqId, durationMs: Date.now() - started },
          { headers: clientRateLimitHeaders }
        );
      } catch (err: unknown) {
        if (req.signal.aborted) return failure(499, "cancelled", "Recording cancelled.");
        if (overallDeadline.aborted) return failure(504, "timeout", "Transcription timed out.");
        if (candidateDeadline.aborted) {
          lastCandidateError = `Candidate ${model} timed out after ${CANDIDATE_TIMEOUT_MS}ms`;
          log(504, false, `Candidate ${model} timed out after ${CANDIDATE_TIMEOUT_MS}ms, failing over to next candidate`);
          continue;
        }

        const rawError = err instanceof Error ? err.message : "Network error";
        const sanitizedError = sanitizeErrorMessage(rawError) || "Network error";
        lastCandidateError = sanitizedError;
        log(502, false, `Candidate ${model} threw error: ${sanitizedError}`);
        continue;
      }
    }

    if (req.signal.aborted) return failure(499, "cancelled", "Recording cancelled.");
    if (overallDeadline.aborted) return failure(504, "timeout", "Transcription timed out.");

    return failure(502, "stt_service_error", `The transcription service is temporarily unavailable. (${lastCandidateError || "All candidates failed"})`);
  } finally {
    if (acquiredLockKey) {
      await releaseConcurrencyLock(upstash.redis, acquiredLockKey, reqId);
    }
  }
}

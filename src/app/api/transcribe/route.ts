import { NextRequest } from "next/server";
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 30;

// Distributed sliding-window rate limiter per client IP via Upstash Redis
let ratelimitInstance: Ratelimit | null = null;
let lastConfiguredUrl = "";
let lastConfiguredToken = "";

function getRateLimiter(): Ratelimit | null {
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();

  if (!url || !token) {
    return null;
  }

  if (!ratelimitInstance || url !== lastConfiguredUrl || token !== lastConfiguredToken) {
    const redis = new Redis({
      url,
      token,
      retry: false,
      signal: () => AbortSignal.timeout(3000),
    });

    ratelimitInstance = new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(30, "60 s"),
      analytics: false,
      prefix: "ratelimit:stt",
    });

    lastConfiguredUrl = url;
    lastConfiguredToken = token;
  }

  return ratelimitInstance;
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

  // 2. Distributed rate limiting via Upstash Redis (Fail-Closed)
  const limiter = getRateLimiter();
  if (!limiter) {
    log(503, false, "Upstash Redis credentials are not configured on server (failing closed)");
    return failure(503, "rate_limiter_unavailable", "Voice transcription service rate limiting is unavailable.");
  }

  let rateLimitResult;
  try {
    rateLimitResult = await limiter.limit(ip);
  } catch (err: unknown) {
    const errMessage = err instanceof Error ? err.message : "Service error";
    log(503, false, `Upstash rate limiter execution failure: ${errMessage} (failing closed)`);
    return failure(503, "rate_limiter_unavailable", "Voice transcription service rate limiting is unavailable.");
  }

  if (!rateLimitResult.success) {
    const resetSec = Math.max(1, Math.ceil((rateLimitResult.reset - Date.now()) / 1000));
    const rateLimitHeaders: Record<string, string> = {
      "Retry-After": resetSec.toString(),
      "X-RateLimit-Limit": rateLimitResult.limit.toString(),
      "X-RateLimit-Remaining": rateLimitResult.remaining.toString(),
      "X-RateLimit-Reset": Math.ceil(rateLimitResult.reset / 1000).toString(),
    };
    return failure(429, "rate_limited", "Too many recordings. Try again in a minute.", `Rate limit exceeded for IP: ${ip}`, rateLimitHeaders);
  }

  clientRateLimitHeaders = {
    "X-RateLimit-Limit": rateLimitResult.limit.toString(),
    "X-RateLimit-Remaining": rateLimitResult.remaining.toString(),
    "X-RateLimit-Reset": Math.ceil(rateLimitResult.reset / 1000).toString(),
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

  // Dedicated ASR models first, followed by multimodal fallback models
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
        let errorBody: {
          error?: {
            code?: number;
            message?: string;
            status?: string;
            details?: Array<{ reason?: string;[key: string]: unknown }>;
          };
        } | null = null;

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

        if (res.status === 404 || res.status === 503 || res.status === 429) {
          log(res.status, false, `Candidate ${model} returned ${res.status}: ${errorDetails || "failing over"}`);
          continue;
        }

        if (res.status === 401 || res.status === 403) {
          return failure(res.status, "stt_credentials", "The transcription service rejected its server credentials.");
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
}

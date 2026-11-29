import http from 'http';
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

console.log('=== Friday Voice Transcription Backend Security Test Suite ===\n');

// 1. Read existing .env.local for Gemini API key
const envPath = path.resolve('.env.local');
const envContent = fs.readFileSync(envPath, 'utf8');
const geminiApiKey = envContent.match(/GEMINI_API_KEY=([^\r\n]+)/)?.[1]?.trim() || '';

// 2. Generate a valid 16kHz mono WAV tone for testing
function createWavAudio(durationSec = 0.5) {
  const sampleRate = 16000;
  const numSamples = Math.floor(sampleRate * durationSec);
  const buffer = Buffer.alloc(44 + numSamples * 2);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + numSamples * 2, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // Mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(numSamples * 2, 40);

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const sample = Math.sin(2 * Math.PI * 440 * t) * 6000;
    buffer.writeInt16LE(Math.round(sample), 44 + i * 2);
  }
  return buffer;
}

const testWavBuffer = createWavAudio(0.5);
const testBase64Audio = testWavBuffer.toString('base64');

// 3. Setup Mock Upstash Redis Server
let mockRedisFailMode = false;
let mockRedisDelayMs = 0;
const ipRequestCounts = new Map();

const mockRedisServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', chunk => body += chunk);
  req.on('end', async () => {
    if (mockRedisDelayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, mockRedisDelayMs));
    }

    if (mockRedisFailMode) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Mock Redis internal server error' }));
      return;
    }

    try {
      const parsed = JSON.parse(body);
      // Upstash pipeline request contains array of commands
      // E.g. [["evalsha", sha, numkeys, key1, key2, ...]]
      let ip = 'default';
      if (Array.isArray(parsed) && parsed[0]) {
        const keyArg = parsed[0][3] || '';
        // Extract identifier from key like "ratelimit:stt:192.168.1.1:..."
        const parts = keyArg.split(':');
        if (parts.length >= 3) {
          ip = parts[2];
        }
      }

      const currentCount = (ipRequestCounts.get(ip) || 0) + 1;
      ipRequestCounts.set(ip, currentCount);

      const limit = 30;
      const remaining = currentCount <= limit ? limit - currentCount : -1;

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ result: [remaining, limit] }]));
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Bad request to mock Redis' }));
    }
  });
});

// 3B. Setup Mock Gemini STT API Server
let mockGeminiMode = 'default';
const mockGeminiCalls = [];
let onMockGeminiRequest = null;

const mockGeminiServer = http.createServer((req, res) => {
  req.on('error', () => {});
  res.on('error', () => {});

  let body = '';
  req.on('data', chunk => body += chunk);
  req.on('end', async () => {
    const url = req.url || '';
    const match = url.match(/\/models\/([^:]+):generateContent/);
    const model = match ? decodeURIComponent(match[1]) : 'unknown';
    mockGeminiCalls.push({ model, url, headers: req.headers, bodyLength: body.length });

    if (typeof onMockGeminiRequest === 'function') {
      try {
        onMockGeminiRequest({ model, url });
      } catch {}
    }

    if (mockGeminiMode === 'first_429_second_ok') {
      if (model === 'gemini-3.5-transcribe') {
        res.writeHead(429, {
          'Content-Type': 'application/json',
          'Retry-After': '5',
        });
        res.end(JSON.stringify({
          error: {
            code: 429,
            message: 'Resource has been exhausted (rate limit exceeded).',
            status: 'RESOURCE_EXHAUSTED',
            details: [{ reason: 'RATE_LIMIT_EXCEEDED' }],
          },
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Transcription succeeded from fallback model' }] } }],
      }));
      return;
    }

    if (mockGeminiMode === 'first_timeout_second_ok') {
      if (model === 'gemini-3.5-transcribe') {
        // Delay longer than candidate timeout (1000ms)
        await new Promise(r => setTimeout(r, 1200));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'late' }] } }] }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Fresh timeout success on candidate 2' }] } }],
      }));
      return;
    }

    if (mockGeminiMode === 'two_timeouts_third_ok') {
      if (model === 'gemini-3.5-transcribe' || model === 'gemini-3.8-flash') {
        await new Promise(r => setTimeout(r, 1050));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'late' }] } }] }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Candidate 3 succeeded within overall deadline' }] } }],
      }));
      return;
    }

    if (mockGeminiMode === 'overall_timeout') {
      // Delay longer than overall deadline (2500ms)
      await new Promise(r => setTimeout(r, 2600));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'too late' }] } }] }));
      return;
    }

    if (mockGeminiMode === 'slow_for_cancel') {
      let clientDisconnected = false;
      const handleClose = () => { clientDisconnected = true; };
      req.on('close', handleClose);
      res.on('close', handleClose);

      await new Promise(r => setTimeout(r, 2000));

      req.off('close', handleClose);
      res.off('close', handleClose);

      if (!clientDisconnected && !res.destroyed && !res.writableEnded) {
        try {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'cancelled' }] } }] }));
        } catch {
          // Handled safely if client disconnected
        }
      }
      return;
    }

    // Default mode: return successful transcript
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'Mock test speech transcript' }] } }],
    }));
  });
});

mockGeminiServer.on('clientError', (err, socket) => {
  if (!socket.destroyed) {
    socket.destroy();
  }
});

async function main() {
  // Start mock Redis
  const redisPort = await new Promise(resolve => {
    mockRedisServer.listen(0, '127.0.0.1', () => {
      resolve(mockRedisServer.address().port);
    });
  });
  console.log(`[Test Harness] Mock Upstash Redis Server running on port ${redisPort}`);

  // Start mock Gemini
  const geminiPort = await new Promise(resolve => {
    mockGeminiServer.listen(0, '127.0.0.1', () => {
      resolve(mockGeminiServer.address().port);
    });
  });
  console.log(`[Test Harness] Mock Gemini Server running on port ${geminiPort}`);

  // Start Next.js production server
  const nextPort = 3099;
  const nextEnv = {
    ...process.env,
    PORT: nextPort.toString(),
    UPSTASH_REDIS_REST_URL: `http://127.0.0.1:${redisPort}`,
    UPSTASH_REDIS_REST_TOKEN: 'mock_token_for_testing_123',
    GEMINI_API_KEY: geminiApiKey || 'mock_gemini_api_key_12345',
    GEMINI_API_BASE_URL: `http://127.0.0.1:${geminiPort}`,
    STT_CANDIDATE_TIMEOUT_MS: '1000',
    STT_OVERALL_TIMEOUT_MS: '2500',
    NODE_ENV: 'production',
    VERCEL: '1', // Simulate Vercel environment
  };

  console.log(`[Test Harness] Spawning Next.js production server on port ${nextPort}...`);
  const nextProcess = spawn('npx', ['next', 'start', '-p', nextPort.toString()], {
    env: nextEnv,
    shell: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let capturedServerLogs = '';
  nextProcess.stdout.on('data', d => {
    capturedServerLogs += d.toString();
  });
  nextProcess.stderr.on('data', d => {
    capturedServerLogs += d.toString();
  });

  // Wait for server to become responsive
  let serverReady = false;
  for (let i = 0; i < 40; i++) {
    try {
      const ping = await fetch(`http://127.0.0.1:${nextPort}/`);
      if (ping.status < 500) {
        serverReady = true;
        break;
      }
    } catch {}
    await new Promise(r => setTimeout(r, 500));
  }

  if (!serverReady) {
    console.error('Failed to start Next.js test server.');
    nextProcess.kill();
    mockRedisServer.close();
    process.exit(1);
  }
  console.log('[Test Harness] Next.js test server is ready!\n');

  try {
    // ==========================================
    // TEST 1: Request below the limit
    // ==========================================
    console.log('--- TEST 1: Request below limit ---');
    const res1 = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/wav',
        'x-vercel-forwarded-for': '198.51.100.10',
      },
      body: testWavBuffer,
    });

    console.log(`  Status: ${res1.status}`);
    console.log(`  Rate-Limit Headers: Limit=${res1.headers.get('x-ratelimit-limit')}, Remaining=${res1.headers.get('x-ratelimit-remaining')}, Reset=${res1.headers.get('x-ratelimit-reset')}`);
    const data1 = await res1.json();
    console.log(`  Body code: ${data1.code || 'success'} (error: ${data1.error || 'none'})`);

    if (res1.status === 429 || res1.status === 503) {
      throw new Error(`Test 1 Failed: unexpected status ${res1.status}`);
    }
    if (!res1.headers.get('x-ratelimit-limit')) {
      throw new Error('Test 1 Failed: missing rate limit headers on allowed response');
    }
    console.log('  PASS: Request below limit processed with rate limit headers.\n');

    // ==========================================
    // TEST 2: Exceeding 30 requests per minute
    // ==========================================
    console.log('--- TEST 2: Exceeding 30 requests per minute ---');
    const targetIp = '198.51.100.20';
    console.log(`  Sending 30 requests from IP ${targetIp}...`);

    await Promise.all(
      Array.from({ length: 30 }, () =>
        fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
          method: 'POST',
          headers: {
            'Content-Type': 'audio/wav',
            'x-vercel-forwarded-for': targetIp,
          },
          body: Buffer.from('x'), // small dummy payload that increments rate limiter immediately
        })
      )
    );

    console.log('  Sending 31st request from same IP...');
    const resOverLimit = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/wav',
        'x-vercel-forwarded-for': targetIp,
      },
      body: testWavBuffer,
    });

    console.log(`  Status: ${resOverLimit.status}`);
    console.log(`  Retry-After: ${resOverLimit.headers.get('retry-after')} seconds`);
    console.log(`  X-RateLimit-Remaining: ${resOverLimit.headers.get('x-ratelimit-remaining')}`);
    const dataOver = await resOverLimit.json();
    console.log(`  Body: ${JSON.stringify(dataOver)}`);

    if (resOverLimit.status !== 429) {
      throw new Error(`Test 2 Failed: expected HTTP 429 but got ${resOverLimit.status}`);
    }
    if (dataOver.code !== 'rate_limited' || !dataOver.error) {
      throw new Error(`Test 2 Failed: error response convention not preserved: ${JSON.stringify(dataOver)}`);
    }
    if (!resOverLimit.headers.get('retry-after')) {
      throw new Error('Test 2 Failed: missing Retry-After header on 429 response');
    }
    console.log('  PASS: 31st request rejected with HTTP 429 and Retry-After header.\n');

    // ==========================================
    // TEST 3: Requests from different client IPs
    // ==========================================
    console.log('--- TEST 3: Requests from different client IPs ---');
    const freshIp = '198.51.100.99';
    console.log(`  Sending request from fresh IP ${freshIp} while previous IP is blocked...`);
    const resDifferentIp = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/wav',
        'x-vercel-forwarded-for': freshIp,
      },
      body: testWavBuffer,
    });

    console.log(`  Status for ${freshIp}: ${resDifferentIp.status}`);
    if (resDifferentIp.status === 429) {
      throw new Error(`Test 3 Failed: fresh IP was unexpectedly blocked: ${resDifferentIp.status}`);
    }
    console.log('  PASS: Different client IPs maintain independent rate limit counters.\n');

    // ==========================================
    // TEST 4: Spoofed X-Forwarded-For headers
    // ==========================================
    console.log('--- TEST 4: Spoofed X-Forwarded-For headers ---');
    console.log(`  Attempting to bypass block by sending spoofed X-Forwarded-For with blocked real IP (${targetIp})...`);
    const resSpoof = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/wav',
        'x-vercel-forwarded-for': targetIp, // Real IP known to Vercel edge
        'X-Forwarded-For': '1.1.1.1, 2.2.2.2, 3.3.3.3', // Spoofed header
      },
      body: testWavBuffer,
    });

    console.log(`  Status with spoofed X-Forwarded-For: ${resSpoof.status}`);
    if (resSpoof.status !== 429) {
      throw new Error(`Test 4 Failed: spoofed X-Forwarded-For bypassed the rate limit! Status: ${resSpoof.status}`);
    }
    console.log('  PASS: Spoofed X-Forwarded-For headers do not bypass trusted edge IP tracking.\n');

    // ==========================================
    // TEST 5: Untrusted Client Rejection in Production
    // ==========================================
    console.log('--- TEST 5: Untrusted client rejection in production ---');
    console.log('  5A: Sending request with only x-real-ip in simulated Vercel production...');
    const resOnlyRealIp = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/wav',
        'x-real-ip': '198.51.100.33', // Must NOT be accepted in production without x-vercel-forwarded-for
      },
      body: testWavBuffer,
    });
    console.log(`  5A Status with only x-real-ip: ${resOnlyRealIp.status}`);
    const dataOnlyRealIp = await resOnlyRealIp.json();
    if (resOnlyRealIp.status !== 400 || dataOnlyRealIp.code !== 'untrusted_client') {
      throw new Error(`Test 5A Failed: expected HTTP 400 untrusted_client for only x-real-ip, got ${resOnlyRealIp.status}`);
    }
    console.log('  PASS 5A: Request containing only x-real-ip is strictly rejected in production.\n');

    console.log('  5B: Sending request with only x-test-client-ip in simulated Vercel production...');
    const resOnlyTestIp = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/wav',
        'x-test-client-ip': '198.51.100.44', // Must NOT be accepted in production
      },
      body: testWavBuffer,
    });
    console.log(`  5B Status with only x-test-client-ip: ${resOnlyTestIp.status}`);
    const dataOnlyTestIp = await resOnlyTestIp.json();
    if (resOnlyTestIp.status !== 400 || dataOnlyTestIp.code !== 'untrusted_client') {
      throw new Error(`Test 5B Failed: expected HTTP 400 untrusted_client for only x-test-client-ip, got ${resOnlyTestIp.status}`);
    }
    console.log('  PASS 5B: Request containing only x-test-client-ip is strictly rejected in production.\n');

    console.log('  5C: Sending request with only spoofed X-Forwarded-For in simulated Vercel production...');
    const resUntrusted = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/wav',
        'X-Forwarded-For': '99.99.99.99', // Only untrusted spoof header
      },
      body: testWavBuffer,
    });
    console.log(`  5C Status with only X-Forwarded-For: ${resUntrusted.status}`);
    const dataUntrusted = await resUntrusted.json();
    if (resUntrusted.status !== 400 || dataUntrusted.code !== 'untrusted_client') {
      throw new Error(`Test 5C Failed: expected HTTP 400 untrusted_client, got ${resUntrusted.status} (${JSON.stringify(dataUntrusted)})`);
    }
    console.log('  PASS 5C: Untrusted client identity safely rejected without fallback assigning.\n');

    // ==========================================
    // TEST 6: Redis Service Failure (Fail-Closed)
    // ==========================================
    console.log('--- TEST 6: Redis service failure (Fail-Closed) ---');
    mockRedisFailMode = true;
    console.log('  Mock Redis server set to fail with HTTP 500...');

    const resFailClosed = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/wav',
        'x-vercel-forwarded-for': '198.51.100.55',
      },
      body: testWavBuffer,
    });

    console.log(`  Status on Redis failure: ${resFailClosed.status}`);
    const dataFailClosed = await resFailClosed.json();
    console.log(`  Body on Redis failure: ${JSON.stringify(dataFailClosed)}`);

    if (resFailClosed.status !== 503 || dataFailClosed.code !== 'rate_limiter_unavailable') {
      throw new Error(`Test 6 Failed: expected HTTP 503 rate_limiter_unavailable, got ${resFailClosed.status}`);
    }
    if (JSON.stringify(dataFailClosed).includes('mock_token_for_testing_123') || JSON.stringify(dataFailClosed).includes(redisPort.toString())) {
      throw new Error('Test 6 Failed: internal credentials or ports leaked in error response');
    }
    console.log('  PASS: Redis failure fails closed with HTTP 503 and zero credential leakage.\n');

    // ==========================================
    // TEST 6B: Redis Request Timeout (strict 3-second timeout)
    // ==========================================
    console.log('--- TEST 6B: Redis request timeout (strict 3-second timeout) ---');
    mockRedisFailMode = false;
    mockRedisDelayMs = 4500; // Mock Redis delay longer than 3-second abort signal
    console.log('  Mock Redis server introduced 4500ms artificial delay (exceeds 3000ms timeout)...');

    const timeoutStart = Date.now();
    const resTimeout = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/wav',
        'x-vercel-forwarded-for': '198.51.100.66',
      },
      body: testWavBuffer,
    });
    const timeoutDuration = Date.now() - timeoutStart;

    console.log(`  Duration: ${timeoutDuration}ms`);
    console.log(`  Status on Redis timeout: ${resTimeout.status}`);
    const dataTimeout = await resTimeout.json();
    console.log(`  Body on Redis timeout: ${JSON.stringify(dataTimeout)}`);

    // Reset delay
    mockRedisDelayMs = 0;

    if (resTimeout.status !== 503 || dataTimeout.code !== 'rate_limiter_unavailable') {
      throw new Error(`Test 6B Failed: expected HTTP 503 rate_limiter_unavailable on timeout, got ${resTimeout.status} (${JSON.stringify(dataTimeout)})`);
    }
    if (timeoutDuration < 2800 || timeoutDuration > 3900) {
      throw new Error(`Test 6B Failed: expected timeout around 3000ms, but took ${timeoutDuration}ms`);
    }
    if (JSON.stringify(dataTimeout).includes('mock_token_for_testing_123') || JSON.stringify(dataTimeout).includes(redisPort.toString())) {
      throw new Error('Test 6B Failed: internal credentials or ports leaked in error response');
    }
    console.log(`  PASS: Request timed out at ${timeoutDuration}ms (< 4500ms delay), aborted cleanly and returned HTTP 503 fail-closed.\n`);

    // ==========================================
    // TEST 7: Audio formats and response compatibility
    // ==========================================
    console.log('--- TEST 7: Audio formats and response compatibility ---');
    mockRedisFailMode = false; // Restore Redis

    // Test JSON/Base64 payload
    console.log('  Submitting valid JSON base64 audio payload...');
    const base64Audio = testBase64Audio;
    const resJsonAudio = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-vercel-forwarded-for': '198.51.100.77',
      },
      body: JSON.stringify({
        audio: `data:audio/wav;base64,${base64Audio}`,
        mimeType: 'audio/wav',
      }),
    });

    console.log(`  JSON base64 status: ${resJsonAudio.status}`);
    const dataJsonAudio = await resJsonAudio.json();
    console.log(`  JSON base64 response code: ${dataJsonAudio.code || 'transcript'}`);
    if (resJsonAudio.status !== 200 && resJsonAudio.status !== 422 && resJsonAudio.status !== 502) {
      throw new Error(`Test 7 Failed: JSON audio rejected with unexpected status ${resJsonAudio.status}`);
    }

    // Test invalid audio magic bytes
    console.log('  Submitting corrupted audio with invalid magic bytes...');
    const corruptedBuffer = Buffer.from('NOT_A_REAL_AUDIO_FILE_DATA_PADDING_LONG_ENOUGH_TO_PASS_MIN_LENGTH_CHECK_1234567890');
    const resCorrupt = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/webm',
        'x-vercel-forwarded-for': '198.51.100.88',
      },
      body: corruptedBuffer,
    });

    console.log(`  Corrupted audio status: ${resCorrupt.status}`);
    const dataCorrupt = await resCorrupt.json();
    console.log(`  Corrupted audio code: ${dataCorrupt.code}`);
    if (resCorrupt.status !== 400 || dataCorrupt.code !== 'invalid_audio') {
      throw new Error(`Test 7 Failed: expected HTTP 400 invalid_audio, got ${resCorrupt.status}`);
    }

    console.log('  PASS: Audio formats, JSON base64, and header validations are 100% preserved.\n');

    // ==========================================
    // TEST 8: Gemini Fallback and Timeout Architecture
    // ==========================================
    console.log('--- TEST 8A: Candidate 1 returns 429, fallback Candidate 2 succeeds ---');
    mockGeminiMode = 'first_429_second_ok';
    const res8A = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': '198.51.100.111' },
      body: testWavBuffer,
    });
    console.log(`  Status: ${res8A.status}`);
    const data8A = await res8A.json();
    console.log(`  Model: ${data8A.model}, Transcript: "${data8A.transcript}"`);
    if (res8A.status !== 200 || data8A.model !== 'gemini-3.8-flash') {
      throw new Error(`Test 8A Failed: expected fallback to gemini-3.8-flash with HTTP 200, got ${res8A.status} (${JSON.stringify(data8A)})`);
    }
    console.log('  PASS 8A: 429 on primary candidate cleanly logs error details and succeeds on fallback model.\n');

    console.log('--- TEST 8B: Candidate 1 times out (1000ms), Candidate 2 gets fresh timeout and succeeds ---');
    mockGeminiMode = 'first_timeout_second_ok';
    const t0_8B = Date.now();
    const res8B = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': '198.51.100.112' },
      body: testWavBuffer,
    });
    const dur8B = Date.now() - t0_8B;
    console.log(`  Duration: ${dur8B}ms, Status: ${res8B.status}`);
    const data8B = await res8B.json();
    console.log(`  Model: ${data8B.model}, Transcript: "${data8B.transcript}"`);
    if (res8B.status !== 200 || data8B.model !== 'gemini-3.8-flash') {
      throw new Error(`Test 8B Failed: expected candidate 2 to succeed after candidate 1 timeout, got ${res8B.status} (${JSON.stringify(data8B)})`);
    }
    if (dur8B < 950 || dur8B > 2200) {
      throw new Error(`Test 8B Failed: expected duration around 1000-1500ms, got ${dur8B}ms`);
    }
    console.log('  PASS 8B: First candidate times out independently; second candidate receives fresh timeout.\n');

    console.log('--- TEST 8C: Candidates 1 & 2 time out; Candidate 3 succeeds before overall deadline ---');
    mockGeminiMode = 'two_timeouts_third_ok';
    const t0_8C = Date.now();
    const res8C = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': '198.51.100.113' },
      body: testWavBuffer,
    });
    const dur8C = Date.now() - t0_8C;
    console.log(`  Duration: ${dur8C}ms, Status: ${res8C.status}`);
    const data8C = await res8C.json();
    console.log(`  Model: ${data8C.model}, Transcript: "${data8C.transcript}"`);
    if (res8C.status !== 200 || data8C.model !== 'gemini-flash-latest') {
      throw new Error(`Test 8C Failed: expected candidate 3 (gemini-flash-latest) to succeed, got ${res8C.status} (${JSON.stringify(data8C)})`);
    }
    console.log('  PASS 8C: Candidates 1 & 2 timed out; candidate 3 succeeded within remaining overall deadline.\n');

    console.log('--- TEST 8D: Overall deadline (2500ms) stops fallback chain and returns HTTP 504 ---');
    mockGeminiMode = 'overall_timeout';
    const t0_8D = Date.now();
    const res8D = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': '198.51.100.114' },
      body: testWavBuffer,
    });
    const dur8D = Date.now() - t0_8D;
    console.log(`  Duration: ${dur8D}ms, Status: ${res8D.status}`);
    const data8D = await res8D.json();
    console.log(`  Body: ${JSON.stringify(data8D)}`);
    if (res8D.status !== 504 || data8D.code !== 'timeout') {
      throw new Error(`Test 8D Failed: expected HTTP 504 timeout on overall deadline, got ${res8D.status}`);
    }
    if (dur8D < 2400 || dur8D > 3500) {
      throw new Error(`Test 8D Failed: expected duration near overall deadline (~2500ms), got ${dur8D}ms`);
    }
    console.log('  PASS 8D: Overall deadline strictly enforced, returning HTTP 504 without leaking.\n');

    console.log('--- TEST 8E: User cancellation stops the fallback chain immediately ---');
    mockGeminiMode = 'slow_for_cancel';
    const callsBefore8E = mockGeminiCalls.length;

    let resolveCandidateReceived;
    const candidateReceivedPromise = new Promise(resolve => {
      resolveCandidateReceived = resolve;
    });

    onMockGeminiRequest = (info) => {
      if (resolveCandidateReceived) {
        const fn = resolveCandidateReceived;
        resolveCandidateReceived = null;
        fn(info);
      }
    };

    const cancelController = new AbortController();
    const cancelPromise = fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': '198.51.100.115' },
      body: testWavBuffer,
      signal: cancelController.signal,
    });

    // 1. Ensure the first mock Gemini candidate has actually received the request before aborting the client
    const candidateInfo = await Promise.race([
      candidateReceivedPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout waiting for mock Gemini candidate to receive request')), 5000)),
    ]);
    console.log(`  First Gemini candidate (${candidateInfo.model}) confirmed receiving request before client cancellation.`);
    if (candidateInfo.model !== 'gemini-3.5-transcribe') {
      throw new Error(`Test 8E Failed: expected first candidate to be gemini-3.5-transcribe, got ${candidateInfo.model}`);
    }

    // 2. Abort the client request
    console.log('  Aborting client request...');
    cancelController.abort();

    // 3. Do not print PASS merely because the client fetch rejects
    let clientAbortError = null;
    try {
      await cancelPromise;
    } catch (err) {
      clientAbortError = err;
      console.log(`  Client abort confirmed: ${err.message}`);
    }

    if (!clientAbortError) {
      throw new Error('Test 8E Failed: client request unexpectedly succeeded despite cancellation');
    }
    if (!cancelController.signal.aborted) {
      throw new Error('Test 8E Failed: cancel controller signal was not marked aborted');
    }

    // 4. Verify that no subsequent Gemini candidate is attempted after cancellation
    await new Promise(r => setTimeout(r, 600));

    const callsAfter8E = mockGeminiCalls.length;
    const callsDuring8E = callsAfter8E - callsBefore8E;
    console.log(`  Candidate calls during cancellation test: ${callsDuring8E}`);

    if (callsDuring8E !== 1) {
      const attempted = mockGeminiCalls.slice(callsBefore8E).map(c => c.model);
      throw new Error(`Test 8E Failed: expected exactly 1 candidate attempt, but ${callsDuring8E} attempts occurred: [${attempted.join(', ')}]`);
    }

    // Verify server logs reflect the cancellation and 499 status
    let hasCancelLog = capturedServerLogs.includes('status: 499') || capturedServerLogs.includes('Recording cancelled.');
    if (!hasCancelLog) {
      await new Promise(r => setTimeout(r, 300));
      hasCancelLog = capturedServerLogs.includes('status: 499') || capturedServerLogs.includes('Recording cancelled.');
      if (!hasCancelLog) {
        throw new Error('Test 8E Failed: server logs do not record request cancellation');
      }
    }

    onMockGeminiRequest = null;
    console.log('  PASS 8E: User cancellation immediately stops candidate processing and no subsequent models were attempted.\n');

    console.log('--- TEST 8F: Sensitive-data leakage and log inspection ---');
    mockGeminiMode = 'default';

    const secretRedisToken = 'mock_token_for_testing_123';
    const secretGeminiKey = geminiApiKey || 'mock_gemini_api_key_12345';
    const rawAudioBase64Snippet = testBase64Audio.slice(0, 60);

    // Issue an active transcription request to inspect live response
    const res8F = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/wav',
        'x-vercel-forwarded-for': '198.51.100.116',
      },
      body: testWavBuffer,
    });
    const res8FText = await res8F.text();
    const res8FHeadersStr = JSON.stringify(Object.fromEntries(res8F.headers.entries()));

    // 1. Verify secrets and audio payload do not appear in live transcription response body or headers
    if (res8FText.includes(secretRedisToken) || res8FHeadersStr.includes(secretRedisToken)) {
      throw new Error('Test 8F Failed: Redis token leaked in transcription response');
    }
    if (secretGeminiKey && (res8FText.includes(secretGeminiKey) || res8FHeadersStr.includes(secretGeminiKey))) {
      throw new Error('Test 8F Failed: Gemini API key leaked in transcription response');
    }
    if (res8FText.includes(rawAudioBase64Snippet)) {
      throw new Error('Test 8F Failed: Raw audio payload content leaked in transcription response');
    }

    // 2. Verify all prior test scenario responses are free of credentials and audio payload
    const priorResponses = [
      data1,
      dataOver,
      dataOnlyRealIp,
      dataOnlyTestIp,
      dataUntrusted,
      dataFailClosed,
      dataTimeout,
      dataJsonAudio,
      dataCorrupt,
      data8A,
      data8B,
      data8C,
      data8D,
    ];
    for (const r of priorResponses) {
      const serialized = JSON.stringify(r || {});
      if (serialized.includes(secretRedisToken)) {
        throw new Error('Test 8F Failed: Redis token found in response payload');
      }
      if (secretGeminiKey && serialized.includes(secretGeminiKey)) {
        throw new Error('Test 8F Failed: Gemini API key found in response payload');
      }
      if (serialized.includes(rawAudioBase64Snippet)) {
        throw new Error('Test 8F Failed: Raw audio content found in response payload');
      }
    }
    console.log('  PASS: Responses verified free of credentials, tokens, and raw audio payloads.');

    // 3. Verify that captured application logs actually exist and contain no leaks
    console.log(`  Inspecting captured application logs (${capturedServerLogs.length} bytes captured)...`);
    if (!capturedServerLogs || capturedServerLogs.length === 0) {
      throw new Error('Test 8F Failed: Application logs were not captured from Next.js server');
    }
    if (!capturedServerLogs.includes('[Friday Transcribe]')) {
      throw new Error('Test 8F Failed: Captured server logs do not contain expected [Friday Transcribe] entries');
    }
    if (capturedServerLogs.includes(secretRedisToken)) {
      throw new Error('Test 8F Failed: Redis token leaked into server logs');
    }
    if (secretGeminiKey && capturedServerLogs.includes(secretGeminiKey)) {
      throw new Error('Test 8F Failed: Gemini API key leaked into server logs');
    }
    if (capturedServerLogs.includes(rawAudioBase64Snippet)) {
      throw new Error('Test 8F Failed: Raw audio payload leaked into server logs');
    }
    console.log('  PASS: Captured application logs inspected and confirmed zero credential or audio data leakage.');

    // 4. Verify mock Gemini request headers without printing sensitive headers
    console.log(`  Inspecting ${mockGeminiCalls.length} mock candidate requests...`);
    for (const call of mockGeminiCalls) {
      const authHeader = (call.headers && call.headers['authorization']) || '';
      if (authHeader.includes(secretRedisToken)) {
        throw new Error('Test 8F Failed: Redis token leaked to Gemini authorization header');
      }
      const allHeadersStr = JSON.stringify(call.headers || {});
      if (allHeadersStr.includes(secretRedisToken)) {
        throw new Error('Test 8F Failed: Redis token leaked to Gemini request headers');
      }
      if (allHeadersStr.includes(rawAudioBase64Snippet)) {
        throw new Error('Test 8F Failed: Raw audio payload leaked to Gemini headers');
      }
    }
    console.log('  PASS 8F: All request headers, application logs, and response payloads verified safe.\n');

    // ==========================================
    // TEST 9: Timeout Environment Variable Clamping and Validation
    // ==========================================
    console.log('--- TEST 9: Timeout Environment Variable Clamping and Validation ---');
    // Extract resolveTimeout from route.ts to test the exact production logic
    const routeCode = fs.readFileSync(path.resolve('src/app/api/transcribe/route.ts'), 'utf8');
    const fnMatch = routeCode.match(/function resolveTimeout[\s\S]*?^}/m);
    if (!fnMatch) throw new Error('Test 9 Failed: resolveTimeout function not found in route.ts');
    // Strip TypeScript type annotations to evaluate in pure Node.js
    const jsFnCode = fnMatch[0]
      .replace(/^function resolveTimeout\([^)]+\): number/, 'function resolveTimeout(raw, defaultMs, minMs, maxMs)')
      + '; return resolveTimeout;';
    const resolveTimeout = new Function(jsFnCode)();

    // 1. Overall timeout default: 24000ms
    const overallDefault = resolveTimeout(undefined, 24000, 1000, 28000);
    if (overallDefault !== 24000) throw new Error(`Test 9.1 Failed: expected 24000, got ${overallDefault}`);

    // 2. Candidate timeout default: 10000ms
    const candidateDefault = resolveTimeout(undefined, 10000, 500, 15000);
    if (candidateDefault !== 10000) throw new Error(`Test 9.2 Failed: expected 10000, got ${candidateDefault}`);

    // 3. Overall timeout above maximum (28000ms) gets clamped
    const overallAboveMax = resolveTimeout('50000', 24000, 1000, 28000);
    if (overallAboveMax !== 28000) throw new Error(`Test 9.3 Failed: expected 28000, got ${overallAboveMax}`);

    const overallExcessive = resolveTimeout('9999999', 24000, 1000, 28000);
    if (overallExcessive !== 28000) throw new Error(`Test 9.4 Failed: expected 28000, got ${overallExcessive}`);

    // 4. Candidate timeout above maximum (15000ms) gets clamped
    const candidateAboveMax = resolveTimeout('30000', 10000, 500, 15000);
    if (candidateAboveMax !== 15000) throw new Error(`Test 9.5 Failed: expected 15000, got ${candidateAboveMax}`);

    // 5. Negative values fall back safely to default
    const overallNegative = resolveTimeout('-500', 24000, 1000, 28000);
    if (overallNegative !== 24000) throw new Error(`Test 9.6 Failed: expected 24000, got ${overallNegative}`);

    const candidateNegative = resolveTimeout('-1', 10000, 500, 15000);
    if (candidateNegative !== 10000) throw new Error(`Test 9.7 Failed: expected 10000, got ${candidateNegative}`);

    // 6. Zero, empty, and non-numeric invalid values fall back safely to default
    if (resolveTimeout('0', 24000, 1000, 28000) !== 24000) throw new Error('Test 9.8 Failed: 0 should fall back to default');
    if (resolveTimeout('', 24000, 1000, 28000) !== 24000) throw new Error('Test 9.9 Failed: empty should fall back to default');
    if (resolveTimeout('   ', 10000, 500, 15000) !== 10000) throw new Error('Test 9.10 Failed: whitespace should fall back to default');
    if (resolveTimeout('invalid_string', 24000, 1000, 28000) !== 24000) throw new Error('Test 9.11 Failed: non-numeric should fall back to default');
    if (resolveTimeout('NaN', 24000, 1000, 28000) !== 24000) throw new Error('Test 9.12 Failed: NaN string should fall back to default');

    // 7. Values below minimum get clamped to minimum
    const overallBelowMin = resolveTimeout('200', 24000, 1000, 28000);
    if (overallBelowMin !== 1000) throw new Error(`Test 9.13 Failed: expected 1000, got ${overallBelowMin}`);

    const candidateBelowMin = resolveTimeout('100', 10000, 500, 15000);
    if (candidateBelowMin !== 500) throw new Error(`Test 9.14 Failed: expected 500, got ${candidateBelowMin}`);

    console.log('  PASS 9: All timeout clamping, fallback, minimum, maximum, and invalid-value boundaries verified.\n');

    // ==========================================
    // TEST 10: Sanitizer and Error Logging Security Verification
    // ==========================================
    console.log('--- TEST 10: Sanitizer and Error Logging Security Verification ---');
    const sanitizeFnMatch = routeCode.match(/function sanitizeErrorMessage[\s\S]*?^}/m);
    if (!sanitizeFnMatch) throw new Error('Test 10 Failed: sanitizeErrorMessage function not found in route.ts');
    const sanitizeJsCode = sanitizeFnMatch[0]
      .replace(/^function sanitizeErrorMessage\([^)]+\): string/, 'function sanitizeErrorMessage(msg)')
      + '; return sanitizeErrorMessage;';
    const sanitizeErrorMessage = new Function(sanitizeJsCode)();

    const sanitizeIdMatch = routeCode.match(/function sanitizeIdentifier[\s\S]*?^}/m);
    if (!sanitizeIdMatch) throw new Error('Test 10 Failed: sanitizeIdentifier function not found in route.ts');
    const sanitizeIdJsCode = sanitizeIdMatch[0]
      .replace(/^function sanitizeIdentifier\([^)]+\): string/, 'function sanitizeIdentifier(val, maxLen = 50)')
      + '; return sanitizeIdentifier;';
    const sanitizeIdentifier = new Function(sanitizeIdJsCode)();

    // 1. key=secret-value becomes key=[REDACTED]
    const keyTest = sanitizeErrorMessage('Error occurred at key=super-secret-12345 in call');
    if (!keyTest.includes('key=[REDACTED]') || keyTest.includes('super-secret-12345')) {
      throw new Error(`Test 10.1 Failed: key value was not properly redacted: "${keyTest}"`);
    }

    // 2. token=secret-value becomes token=[REDACTED]
    const tokenTest = sanitizeErrorMessage('Request failed with token=bearer-top-secret-9999 and more');
    if (!tokenTest.includes('token=[REDACTED]') || tokenTest.includes('bearer-top-secret-9999')) {
      throw new Error(`Test 10.2 Failed: token value was not properly redacted: "${tokenTest}"`);
    }

    // 3. Newline injection is removed from message
    const newlineTest = sanitizeErrorMessage('Header line 1\r\nHeader line 2\nInjected log line');
    if (newlineTest.includes('\n') || newlineTest.includes('\r')) {
      throw new Error(`Test 10.3 Failed: newlines were not removed from error message: "${newlineTest}"`);
    }

    // 4. Identifier sanitization strips control chars, spaces, and injections from status/reason
    const statusInjected = sanitizeIdentifier('RESOURCE_EXHAUSTED\r\nFAKE_LOG_ENTRY: hello', 50);
    if (statusInjected.includes('\r') || statusInjected.includes('\n') || statusInjected.includes(' ') || statusInjected.includes(':')) {
      throw new Error(`Test 10.4 Failed: identifier contains invalid characters: "${statusInjected}"`);
    }

    console.log('  PASS 10: All credential parameter redacting, newline injection removal, and identifier boundaries verified.\n');

    console.log('================================================================');
    console.log('ALL SECURITY, RATE LIMITING, AND TIMEOUT REGRESSION TESTS PASSED!');
    console.log('================================================================');
  } finally {
    console.log('[Test Harness] Shutting down test processes...');
    try {
      if (process.platform === 'win32' && nextProcess.pid) {
        spawn('taskkill', ['/F', '/T', '/PID', nextProcess.pid.toString()]);
      } else {
        nextProcess.kill('SIGKILL');
      }
    } catch {}
    mockRedisServer.close();
    mockGeminiServer.close();
  }
}

main().then(() => {
  process.exit(0);
}).catch(err => {
  console.error('[Test Harness] FATAL TEST ERROR:', err);
  process.exit(1);
});

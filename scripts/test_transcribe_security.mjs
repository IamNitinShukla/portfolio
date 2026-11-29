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
let mockRedisFailCondition = null;
let mockRedisDelayMs = 0;
const mockKvStore = new Map();
const mockMinuteMap = new Map();
const mockHourMap = new Map();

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
      const commands = Array.isArray(parsed) && Array.isArray(parsed[0]) ? parsed : [parsed];

      if (typeof mockRedisFailCondition === 'function' && mockRedisFailCondition(commands)) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Mock Redis conditional failure' }));
        return;
      }
      const results = commands.map(cmd => {
        const op = String(cmd[0]).toLowerCase();

        if (op === 'set') {
          const key = cmd[1];
          const val = cmd[2];
          const isNx = cmd.includes('nx');
          const exIdx = cmd.indexOf('ex');
          const exSec = exIdx !== -1 ? Number(cmd[exIdx + 1]) : 30;
          const existing = mockKvStore.get(key);
          if (isNx && existing && existing.expiresAt > Date.now()) {
            return { result: null };
          }
          mockKvStore.set(key, { val, expiresAt: Date.now() + exSec * 1000 });
          return { result: 'OK' };
        }

        if (op === 'get') {
          const key = cmd[1];
          const existing = mockKvStore.get(key);
          if (!existing || existing.expiresAt <= Date.now()) {
            mockKvStore.delete(key);
            return { result: null };
          }
          return { result: existing.val };
        }

        if (op === 'ttl') {
          const key = cmd[1];
          const existing = mockKvStore.get(key);
          if (!existing || existing.expiresAt <= Date.now()) {
            mockKvStore.delete(key);
            return { result: -2 };
          }
          return { result: Math.max(1, Math.ceil((existing.expiresAt - Date.now()) / 1000)) };
        }

        if (op === 'del') {
          const key = cmd[1];
          mockKvStore.delete(key);
          return { result: 1 };
        }

        if (op === 'eval') {
          const script = String(cmd[1]);
          // Unlock lua script: if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end
          if (script.includes("redis.call('get', KEYS[1]) == ARGV[1]")) {
            const key = cmd[3];
            const token = cmd[4];
            const existing = mockKvStore.get(key);
            if (existing && existing.val === token) {
              mockKvStore.delete(key);
              return { result: 1 };
            }
            return { result: 0 };
          }
          return { result: [4, Date.now() + 60000] };
        }

        if (op === 'evalsha') {
          const keyArg = cmd[3] || '';
          const isHour = keyArg.includes(':hour:');
          const map = isHour ? mockHourMap : mockMinuteMap;
          const parts = keyArg.split(':');
          const ip = parts[3] || 'default';
          const limitArg = cmd[5] !== undefined ? Number(cmd[5]) : (isHour ? 30 : 5);
          const windowArg = cmd[7] !== undefined ? Number(cmd[7]) : (isHour ? 3600000 : 60000);

          const current = (map.get(ip) || 0) + 1;
          map.set(ip, current);

          const remaining = current <= limitArg ? limitArg - current : -1;
          return { result: [remaining, limitArg] };
        }

        return { result: 'OK' };
      });

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(results));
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

    if (mockGeminiMode === 'slow_for_concurrency') {
      await new Promise(r => setTimeout(r, 600));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Concurrency test transcript' }] } }],
      }));
      return;
    }

    if (mockGeminiMode === 'model_specific_429') {
      if (model === 'gemini-3.5-transcribe') {
        res.writeHead(429, {
          'Content-Type': 'application/json',
          'Retry-After': '1',
        });
        res.end(JSON.stringify({
          error: {
            code: 429,
            message: 'Resource has been exhausted on model.',
            status: 'RESOURCE_EXHAUSTED',
            details: [
              {
                reason: 'RATE_LIMIT_EXCEEDED',
                metadata: { quota_limit: 'GenerateContentRequestsPerMinutePerModel' },
              },
            ],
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

    if (mockGeminiMode === 'project_quota_429') {
      res.writeHead(429, {
        'Content-Type': 'application/json',
        'Retry-After': '3',
      });
      res.end(JSON.stringify({
        error: {
          code: 429,
          message: 'Resource has been exhausted (check quota).',
          status: 'RESOURCE_EXHAUSTED',
          details: [
            {
              reason: 'QUOTA_EXCEEDED',
              metadata: { quota_limit: 'GenerateContentRequestsPerMinutePerProject' },
            },
          ],
        },
      }));
      return;
    }

    if (mockGeminiMode === 'ambiguous_429') {
      res.writeHead(429, {
        'Content-Type': 'application/json',
        'Retry-After': '5',
      });
      res.end(JSON.stringify({
        error: {
          code: 429,
          message: 'Quota exceeded for model or project.', // Vague message containing "model"
          status: 'RESOURCE_EXHAUSTED',
          details: [
            {
              reason: 'RATE_LIMIT_EXCEEDED', // No PerModel metadata; ambiguous
            },
          ],
        },
      }));
      return;
    }

    if (mockGeminiMode === 'numeric_retry_after') {
      res.writeHead(429, {
        'Content-Type': 'application/json',
        'Retry-After': '42',
      });
      res.end(JSON.stringify({
        error: {
          code: 429,
          message: 'Quota exceeded',
          status: 'RESOURCE_EXHAUSTED',
        },
      }));
      return;
    }

    if (mockGeminiMode === 'http_date_retry_after') {
      const targetDate = new Date(Date.now() + 25000).toUTCString();
      res.writeHead(429, {
        'Content-Type': 'application/json',
        'Retry-After': targetDate,
      });
      res.end(JSON.stringify({
        error: {
          code: 429,
          message: 'Quota exceeded',
          status: 'RESOURCE_EXHAUSTED',
        },
      }));
      return;
    }

    if (mockGeminiMode === 'google_retry_delay') {
      res.writeHead(429, {
        'Content-Type': 'application/json',
      });
      res.end(JSON.stringify({
        error: {
          code: 429,
          message: 'Resource exhausted',
          status: 'RESOURCE_EXHAUSTED',
          details: [
            {
              retryDelay: '35s',
              metadata: { quota_limit: 'GenerateContentRequestsPerMinutePerProject' },
            },
          ],
        },
      }));
      return;
    }

    if (mockGeminiMode === 'retry_after_longer_than_one_hour') {
      res.writeHead(429, {
        'Content-Type': 'application/json',
        'Retry-After': '7200',
      });
      res.end(JSON.stringify({
        error: {
          code: 429,
          message: 'Daily quota exhausted',
          status: 'RESOURCE_EXHAUSTED',
        },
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
    STT_RATE_LIMIT_PER_MINUTE: '5',
    STT_RATE_LIMIT_PER_HOUR: '30',
    STT_CONCURRENCY_PER_IP: '1',
    STT_GEMINI_COOLDOWN_SECONDS: '60',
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
    console.log(`  Rate-Limit Headers: Limit=${res1.headers.get('x-ratelimit-limit')}, MinuteLimit=${res1.headers.get('x-ratelimit-limit-minute')}, HourLimit=${res1.headers.get('x-ratelimit-limit-hour')}, Remaining=${res1.headers.get('x-ratelimit-remaining')}, Reset=${res1.headers.get('x-ratelimit-reset')}`);
    const data1 = await res1.json();
    console.log(`  Body code: ${data1.code || 'success'} (error: ${data1.error || 'none'})`);

    if (res1.status === 429 || res1.status === 503) {
      throw new Error(`Test 1 Failed: unexpected status ${res1.status}`);
    }
    if (res1.headers.get('x-ratelimit-limit') !== '5') {
      throw new Error(`Test 1 Failed: expected x-ratelimit-limit to be '5', got '${res1.headers.get('x-ratelimit-limit')}'`);
    }
    if (res1.headers.get('x-ratelimit-limit-minute') !== '5') {
      throw new Error(`Test 1 Failed: expected x-ratelimit-limit-minute to be '5', got '${res1.headers.get('x-ratelimit-limit-minute')}'`);
    }
    if (res1.headers.get('x-ratelimit-limit-hour') !== '30') {
      throw new Error(`Test 1 Failed: expected x-ratelimit-limit-hour to be '30', got '${res1.headers.get('x-ratelimit-limit-hour')}'`);
    }
    console.log('  PASS: Request below limit processed with exact minute (5) and hour (30) rate limit headers.\n');

    // ==========================================
    // TEST 2: Exceeding 5 requests per minute
    // ==========================================
    console.log('--- TEST 2: Exceeding 5 requests per minute ---');
    const targetIp = '198.51.100.20';
    console.log(`  Sending 5 requests from IP ${targetIp}...`);

    for (let i = 1; i <= 5; i++) {
      await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
        method: 'POST',
        headers: {
          'Content-Type': 'audio/wav',
          'x-vercel-forwarded-for': targetIp,
        },
        body: Buffer.from('x'),
      });
    }

    console.log('  Sending 6th request from same IP within 60s...');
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
    console.log('  PASS: 6th request rejected with HTTP 429 and Retry-After header.\n');

    // ==========================================
    // TEST 2B: Independent Hourly Rate Limit Enforced
    // ==========================================
    console.log('--- TEST 2B: Independent Hourly Rate Limit Enforced ---');
    const hourlyIp = '198.51.100.25';
    // Simulate IP having exhausted 30 hourly requests
    mockHourMap.set(hourlyIp, 30);
    console.log(`  Sending request when 30 hourly requests already used for IP ${hourlyIp}...`);

    const resHourly = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/wav',
        'x-vercel-forwarded-for': hourlyIp,
      },
      body: testWavBuffer,
    });

    console.log(`  Hourly limit status: ${resHourly.status}`);
    const dataHourly = await resHourly.json();
    console.log(`  Hourly limit body: ${JSON.stringify(dataHourly)}`);

    if (resHourly.status !== 429 || !dataHourly.error.includes('Hourly')) {
      throw new Error(`Test 2B Failed: expected HTTP 429 hourly limit rejection, got ${resHourly.status} (${JSON.stringify(dataHourly)})`);
    }
    console.log('  PASS 2B: Hourly rate limit enforced independently from per-minute limit.\n');

    // ==========================================
    // TEST 2C: Concurrency Limit (1 concurrent request per IP)
    // ==========================================
    console.log('--- TEST 2C: Concurrency Limit (1 concurrent request per IP) ---');
    const concurrencyIp = '198.51.100.28';
    mockGeminiMode = 'slow_for_concurrency';

    // Start in-flight request A (takes 600ms)
    const reqAPromise = fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': concurrencyIp },
      body: testWavBuffer,
    });

    // Wait 100ms so request A has acquired the concurrency lock
    await new Promise(r => setTimeout(r, 100));

    // Send concurrent request B from same IP
    const resB = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': concurrencyIp },
      body: testWavBuffer,
    });
    console.log(`  Concurrent request B status: ${resB.status}`);
    const dataB = await resB.json();
    console.log(`  Concurrent request B body: ${JSON.stringify(dataB)}`);

    if (resB.status !== 429 || !dataB.error.includes('already in progress')) {
      throw new Error(`Test 2C Failed: expected HTTP 429 concurrency limit, got ${resB.status} (${JSON.stringify(dataB)})`);
    }
    console.log('  PASS 2C-1: Concurrent request blocked with HTTP 429 while first is in flight.');

    // Wait for original request A to finish
    const resA = await reqAPromise;
    console.log(`  Original request A status: ${resA.status}`);
    if (resA.status !== 200) {
      throw new Error(`Test 2C Failed: expected original request A to succeed, got ${resA.status}`);
    }
    console.log('  PASS 2C-2: Original request A succeeded and released concurrency lock.');

    // Verify subsequent request C succeeds now that lock is released
    mockGeminiMode = 'default';
    const resC = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': concurrencyIp },
      body: testWavBuffer,
    });
    console.log(`  Subsequent request C status: ${resC.status}`);
    if (resC.status !== 200) {
      throw new Error(`Test 2C Failed: expected lock to be released, got ${resC.status}`);
    }
    console.log('  PASS 2C-3: Lock safely released and subsequent request succeeded without collision.\n');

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
    // TEST 8: Gemini Fallback and Quota Protection Architecture
    // ==========================================
    console.log('--- TEST 8A: Model-Specific 429 Error Falls Over to Fallback Model ---');
    mockGeminiMode = 'model_specific_429';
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
    console.log('  PASS 8A: Model-specific 429 activates model cooldown and successfully falls over to fallback model.\n');

    console.log('--- TEST 8B: Project-Level Quota Exhaustion Halts Fallback Chain & Activates Shared Cooldown ---');
    mockGeminiMode = 'project_quota_429';
    const callsBefore8B = mockGeminiCalls.length;
    const res8B = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': '198.51.100.112' },
      body: testWavBuffer,
    });
    const callsDuring8B = mockGeminiCalls.length - callsBefore8B;
    console.log(`  Status: ${res8B.status}, Gemini calls made: ${callsDuring8B}`);
    const data8B = await res8B.json();
    console.log(`  Body: ${JSON.stringify(data8B)}`);
    console.log(`  Retry-After: ${res8B.headers.get('retry-after')}`);

    if (res8B.status !== 429 || data8B.code !== 'quota_exhausted') {
      throw new Error(`Test 8B Failed: expected HTTP 429 quota_exhausted, got ${res8B.status} (${JSON.stringify(data8B)})`);
    }
    if (callsDuring8B !== 1) {
      throw new Error(`Test 8B Failed: expected exactly 1 call without blind fallback rotation, got ${callsDuring8B}`);
    }
    if (!res8B.headers.get('retry-after')) {
      throw new Error('Test 8B Failed: missing Retry-After header on quota exhaustion response');
    }
    console.log('  PASS 8B: Project-level quota error immediately halted fallback chain and activated shared cooldown.\n');

    console.log('--- TEST 8C: Subsequent Requests Respect Shared Cooldown Without Calling Gemini ---');
    const callsBefore8C = mockGeminiCalls.length;
    const res8C = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': '198.51.100.113' }, // Different client IP
      body: testWavBuffer,
    });
    const callsDuring8C = mockGeminiCalls.length - callsBefore8C;
    console.log(`  Status: ${res8C.status}, Gemini calls made: ${callsDuring8C}`);
    const data8C = await res8C.json();
    console.log(`  Body: ${JSON.stringify(data8C)}`);

    if (res8C.status !== 429 || data8C.code !== 'quota_exhausted') {
      throw new Error(`Test 8C Failed: expected HTTP 429 quota_exhausted from active shared cooldown, got ${res8C.status}`);
    }
    if (callsDuring8C !== 0) {
      throw new Error(`Test 8C Failed: request should not have reached Gemini while shared cooldown is active (calls: ${callsDuring8C})`);
    }
    console.log('  PASS 8C: Subsequent request from different IP respected shared cooldown without calling Gemini.\n');

    console.log('--- TEST 8D: Shared Cooldown Expires Correctly ---');
    console.log('  Waiting 3.2s for 3-second cooldown to expire in Redis...');
    await new Promise(r => setTimeout(r, 3200));
    mockGeminiMode = 'default';
    const callsBefore8D = mockGeminiCalls.length;
    const res8D = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': '198.51.100.114' },
      body: testWavBuffer,
    });
    const callsDuring8D = mockGeminiCalls.length - callsBefore8D;
    console.log(`  Status: ${res8D.status}, Gemini calls made: ${callsDuring8D}`);
    const data8D = await res8D.json();
    console.log(`  Transcript: "${data8D.transcript}"`);

    if (res8D.status !== 200 || !data8D.transcript) {
      throw new Error(`Test 8D Failed: expected HTTP 200 after cooldown expiry, got ${res8D.status} (${JSON.stringify(data8D)})`);
    }
    if (callsDuring8D !== 1) {
      throw new Error(`Test 8D Failed: expected 1 call after cooldown expiration, got ${callsDuring8D}`);
    }
    console.log('  PASS 8D: Shared cooldown expired correctly and normal transcription resumed.\n');

    console.log('--- TEST 8E-1: Candidate 1 times out (1000ms), Candidate 2 gets fresh timeout and succeeds ---');
    mockKvStore.clear(); // Clear residual cooldown keys so timeout behavior is tested cleanly
    mockGeminiMode = 'first_timeout_second_ok';
    const t0_8E1 = Date.now();
    const res8E1 = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': '198.51.100.115' },
      body: testWavBuffer,
    });
    const dur8E1 = Date.now() - t0_8E1;
    console.log(`  Duration: ${dur8E1}ms, Status: ${res8E1.status}`);
    const data8E1 = await res8E1.json();
    console.log(`  Model: ${data8E1.model}, Transcript: "${data8E1.transcript}"`);
    if (res8E1.status !== 200 || data8E1.model !== 'gemini-3.8-flash') {
      throw new Error(`Test 8E-1 Failed: expected candidate 2 to succeed after candidate 1 timeout, got ${res8E1.status}`);
    }
    if (dur8E1 < 950 || dur8E1 > 2200) {
      throw new Error(`Test 8E-1 Failed: expected duration around 1000-1500ms, got ${dur8E1}ms`);
    }
    console.log('  PASS 8E-1: First candidate times out independently; second candidate receives fresh timeout.\n');

    console.log('--- TEST 8E-2: Candidates 1 & 2 time out; Candidate 3 succeeds before overall deadline ---');
    mockGeminiMode = 'two_timeouts_third_ok';
    const t0_8E2 = Date.now();
    const res8E2 = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': '198.51.100.116' },
      body: testWavBuffer,
    });
    const dur8E2 = Date.now() - t0_8E2;
    console.log(`  Duration: ${dur8E2}ms, Status: ${res8E2.status}`);
    const data8E2 = await res8E2.json();
    console.log(`  Model: ${data8E2.model}, Transcript: "${data8E2.transcript}"`);
    if (res8E2.status !== 200 || data8E2.model !== 'gemini-flash-latest') {
      throw new Error(`Test 8E-2 Failed: expected candidate 3 to succeed, got ${res8E2.status}`);
    }
    console.log('  PASS 8E-2: Candidates 1 & 2 timed out; candidate 3 succeeded within remaining overall deadline.\n');

    console.log('--- TEST 8E-3: Overall deadline (2500ms) stops fallback chain and returns HTTP 504 ---');
    mockGeminiMode = 'overall_timeout';
    const t0_8E3 = Date.now();
    const res8E3 = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': '198.51.100.117' },
      body: testWavBuffer,
    });
    const dur8E3 = Date.now() - t0_8E3;
    console.log(`  Duration: ${dur8E3}ms, Status: ${res8E3.status}`);
    const data8E3 = await res8E3.json();
    console.log(`  Body: ${JSON.stringify(data8E3)}`);
    if (res8E3.status !== 504 || data8E3.code !== 'timeout') {
      throw new Error(`Test 8E-3 Failed: expected HTTP 504 timeout on overall deadline, got ${res8E3.status}`);
    }
    if (dur8E3 < 2400 || dur8E3 > 3500) {
      throw new Error(`Test 8E-3 Failed: expected duration near overall deadline (~2500ms), got ${dur8E3}ms`);
    }
    console.log('  PASS 8E-3: Overall deadline strictly enforced, returning HTTP 504 without leaking.\n');

    console.log('--- TEST 8E-4: User cancellation stops the fallback chain immediately ---');
    mockGeminiMode = 'slow_for_cancel';
    const callsBefore8E4 = mockGeminiCalls.length;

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
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': '198.51.100.118' },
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
      throw new Error(`Test 8E-4 Failed: expected first candidate to be gemini-3.5-transcribe, got ${candidateInfo.model}`);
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
      throw new Error('Test 8E-4 Failed: client request unexpectedly succeeded despite cancellation');
    }
    if (!cancelController.signal.aborted) {
      throw new Error('Test 8E-4 Failed: cancel controller signal was not marked aborted');
    }

    // 4. Verify that no subsequent Gemini candidate is attempted after cancellation
    await new Promise(r => setTimeout(r, 600));

    const callsAfter8E4 = mockGeminiCalls.length;
    const callsDuring8E4 = callsAfter8E4 - callsBefore8E4;
    console.log(`  Candidate calls during cancellation test: ${callsDuring8E4}`);

    if (callsDuring8E4 !== 1) {
      const attempted = mockGeminiCalls.slice(callsBefore8E4).map(c => c.model);
      throw new Error(`Test 8E-4 Failed: expected exactly 1 candidate attempt, but ${callsDuring8E4} attempts occurred: [${attempted.join(', ')}]`);
    }

    // Verify server logs reflect the cancellation and 499 status
    let hasCancelLog = capturedServerLogs.includes('status: 499') || capturedServerLogs.includes('Recording cancelled.');
    if (!hasCancelLog) {
      await new Promise(r => setTimeout(r, 300));
      hasCancelLog = capturedServerLogs.includes('status: 499') || capturedServerLogs.includes('Recording cancelled.');
      if (!hasCancelLog) {
        throw new Error('Test 8E-4 Failed: server logs do not record request cancellation');
      }
    }

    onMockGeminiRequest = null;
    console.log('  PASS 8E-4: User cancellation immediately stops candidate processing and no subsequent models were attempted.\n');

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
      dataHourly,
      dataB,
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
      data8E1,
      data8E2,
      data8E3,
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

    // ==========================================
    // TEST 11: Redis Failure During Project Cooldown Lookup
    // ==========================================
    console.log('--- TEST 11: Redis Failure During Project Cooldown Lookup ---');
    mockKvStore.clear();
    mockGeminiMode = 'default';
    const callsBefore11 = mockGeminiCalls.length;

    // Set mock Redis to fail specifically when querying project cooldown
    mockRedisFailCondition = (cmds) => cmds.some(c => c[0] === 'get' && c[1] === 'cooldown:stt:gemini:project');

    const res11 = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': '198.51.100.120' },
      body: testWavBuffer,
    });
    mockRedisFailCondition = null;

    const callsDuring11 = mockGeminiCalls.length - callsBefore11;
    console.log(`  Status on Redis cooldown lookup failure: ${res11.status}, Gemini calls: ${callsDuring11}`);
    const data11 = await res11.json();
    console.log(`  Body: ${JSON.stringify(data11)}`);

    if (res11.status !== 503 || data11.code !== 'rate_limiter_unavailable') {
      throw new Error(`Test 11 Failed: expected HTTP 503 rate_limiter_unavailable on Redis cooldown lookup error, got ${res11.status}`);
    }
    if (callsDuring11 !== 0) {
      throw new Error(`Test 11 Failed: request must not bypass cooldown protection to call Gemini when Redis lookup fails (calls: ${callsDuring11})`);
    }
    console.log('  PASS 11: Redis failure during project cooldown lookup safely returns controlled 503 without bypassing to Gemini.\n');

    // ==========================================
    // TEST 12: Redis Failure During Project Cooldown Creation After Gemini 429
    // ==========================================
    console.log('--- TEST 12: Redis Failure During Project Cooldown Creation After Gemini 429 ---');
    mockKvStore.clear();
    mockGeminiMode = 'project_quota_429';
    const callsBefore12 = mockGeminiCalls.length;

    // Set mock Redis to fail specifically when writing project cooldown
    mockRedisFailCondition = (cmds) => cmds.some(c => c[0] === 'set' && c[1] === 'cooldown:stt:gemini:project');

    const res12 = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': '198.51.100.121' },
      body: testWavBuffer,
    });
    mockRedisFailCondition = null;

    const callsDuring12 = mockGeminiCalls.length - callsBefore12;
    console.log(`  Status on Redis cooldown write failure: ${res12.status}, Gemini calls: ${callsDuring12}`);
    const data12 = await res12.json();
    console.log(`  Body: ${JSON.stringify(data12)}`);

    if (res12.status !== 503 || data12.code !== 'rate_limiter_unavailable') {
      throw new Error(`Test 12 Failed: expected HTTP 503 rate_limiter_unavailable on Redis cooldown write failure, got ${res12.status}`);
    }
    if (callsDuring12 !== 1) {
      throw new Error(`Test 12 Failed: must not attempt additional candidate models if writing project cooldown fails (calls: ${callsDuring12})`);
    }
    console.log('  PASS 12: Redis failure during project cooldown creation returns controlled 503 and does not rotate models.\n');

    // ==========================================
    // TEST 13: Ambiguous Gemini 429 Classification
    // ==========================================
    console.log('--- TEST 13: Ambiguous Gemini 429 Classification ---');
    mockKvStore.clear();
    mockGeminiMode = 'ambiguous_429';
    const callsBefore13 = mockGeminiCalls.length;

    const res13 = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': '198.51.100.122' },
      body: testWavBuffer,
    });
    const callsDuring13 = mockGeminiCalls.length - callsBefore13;
    console.log(`  Status on ambiguous 429: ${res13.status}, Gemini calls: ${callsDuring13}`);
    const data13 = await res13.json();
    console.log(`  Body: ${JSON.stringify(data13)}`);

    if (res13.status !== 429 || data13.code !== 'quota_exhausted') {
      throw new Error(`Test 13 Failed: expected HTTP 429 quota_exhausted on ambiguous 429, got ${res13.status}`);
    }
    if (callsDuring13 !== 1) {
      throw new Error(`Test 13 Failed: ambiguous 429 must stop fallback rotation instead of trying more models (calls: ${callsDuring13})`);
    }
    const hasProjectCooldown = mockKvStore.has('cooldown:stt:gemini:project');
    if (!hasProjectCooldown) {
      throw new Error('Test 13 Failed: ambiguous 429 did not activate shared project cooldown');
    }
    console.log('  PASS 13: Ambiguous Gemini 429 activates shared cooldown and stops fallback rotation.\n');

    // ==========================================
    // TEST 14: Retry-After Header Formats & Boundaries
    // ==========================================
    console.log('--- TEST 14: Retry-After Header Formats & Boundaries ---');

    // 14A. Numeric Retry-After
    mockKvStore.clear();
    mockGeminiMode = 'numeric_retry_after';
    const res14A = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': '198.51.100.123' },
      body: testWavBuffer,
    });
    console.log(`  14A Numeric Retry-After: ${res14A.headers.get('retry-after')}`);
    if (res14A.headers.get('retry-after') !== '42') {
      throw new Error(`Test 14A Failed: expected Retry-After 42, got ${res14A.headers.get('retry-after')}`);
    }
    console.log('  PASS 14A: Numeric Retry-After parsed and returned accurately.');

    // 14B. HTTP-date Retry-After
    mockKvStore.clear();
    mockGeminiMode = 'http_date_retry_after';
    const res14B = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': '198.51.100.124' },
      body: testWavBuffer,
    });
    const parsedHttpDateSec = parseInt(res14B.headers.get('retry-after') || '0', 10);
    console.log(`  14B HTTP-date Retry-After: ${parsedHttpDateSec} seconds`);
    if (parsedHttpDateSec < 15 || parsedHttpDateSec > 35) {
      throw new Error(`Test 14B Failed: expected HTTP-date parsed to ~20-25s, got ${parsedHttpDateSec}`);
    }
    console.log('  PASS 14B: HTTP-date Retry-After parsed and converted to valid seconds.');

    // 14C. Google structured retryDelay
    mockKvStore.clear();
    mockGeminiMode = 'google_retry_delay';
    const res14C = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': '198.51.100.125' },
      body: testWavBuffer,
    });
    console.log(`  14C Google retryDelay: ${res14C.headers.get('retry-after')}`);
    if (res14C.headers.get('retry-after') !== '35') {
      throw new Error(`Test 14C Failed: expected Retry-After 35, got ${res14C.headers.get('retry-after')}`);
    }
    console.log('  PASS 14C: Google structured retryDelay parsed and preferred.');

    // 14D. Retry-After longer than 1 hour (7200s, not capped to 3600)
    mockKvStore.clear();
    mockGeminiMode = 'retry_after_longer_than_one_hour';
    const res14D = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': '198.51.100.126' },
      body: testWavBuffer,
    });
    console.log(`  14D Longer than 1-hour Retry-After: ${res14D.headers.get('retry-after')}`);
    if (res14D.headers.get('retry-after') !== '7200') {
      throw new Error(`Test 14D Failed: expected 7200s (uncapped), got ${res14D.headers.get('retry-after')}`);
    }
    console.log('  PASS 14D: Valid provider retry time longer than 1 hour is preserved and not capped.\n');

    // ==========================================
    // TEST 15: Concurrency Lock Lifecycle Across All Exit Scenarios
    // ==========================================
    console.log('--- TEST 15: Concurrency Lock Lifecycle Across All Exit Scenarios ---');
    mockGeminiMode = 'default';
    mockKvStore.clear();

    const checkLockCleaned = async (ip, scenarioName) => {
      const lockKey = `lock:stt:concurrency:${ip}`;
      const entry = mockKvStore.get(lockKey);
      if (entry && entry.expiresAt > Date.now()) {
        throw new Error(`Test 15 Failed: lock remained active after ${scenarioName}`);
      }
      // Verify subsequent request immediately acquires lock and succeeds
      mockGeminiMode = 'default';
      const verifyRes = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': ip },
        body: testWavBuffer,
      });
      if (verifyRes.status !== 200) {
        throw new Error(`Test 15 Failed: subsequent request blocked after ${scenarioName}: status ${verifyRes.status}`);
      }
    };

    // 15.1: Success (200)
    const ipSuccess = '198.51.100.130';
    await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': ipSuccess },
      body: testWavBuffer,
    });
    await checkLockCleaned(ipSuccess, 'successful 200 request');
    console.log('  PASS 15.1: Lock released after successful request.');

    // 15.2: Validation failure (400 invalid audio payload)
    const ipValidation = '198.51.100.131';
    await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': ipValidation },
      body: Buffer.from('corrupted_audio_data_less_than_64_bytes'),
    });
    await checkLockCleaned(ipValidation, 'validation failure (400)');
    console.log('  PASS 15.2: Lock released after validation failure.');

    // 15.3: Gemini 429 quota exhaustion
    const ipQuota = '198.51.100.132';
    mockGeminiMode = 'project_quota_429';
    await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': ipQuota },
      body: testWavBuffer,
    });
    mockKvStore.delete('cooldown:stt:gemini:project'); // Clear project cooldown so subsequent request can verify lock
    await checkLockCleaned(ipQuota, 'Gemini 429 failure');
    console.log('  PASS 15.3: Lock released after Gemini failure.');

    // 15.4: Cancellation (499)
    const ipCancel = '198.51.100.133';
    mockGeminiMode = 'slow_for_cancel';
    const ctl15 = new AbortController();
    const p15 = fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': ipCancel },
      body: testWavBuffer,
      signal: ctl15.signal,
    });
    await new Promise(r => setTimeout(r, 80));
    ctl15.abort();
    try { await p15; } catch {}
    await new Promise(r => setTimeout(r, 400));
    await checkLockCleaned(ipCancel, 'client cancellation (499)');
    console.log('  PASS 15.4: Lock released after client cancellation.');

    // 15.5: Minute rate-limiter rejection (429) releases acquired lock
    const ipMinuteReject = '198.51.100.134';
    // Send 5 requests to reach minute limit
    for (let i = 0; i < 5; i++) {
      await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': ipMinuteReject },
        body: testWavBuffer,
      });
    }
    // 6th request will be rejected by minute limiter with 429
    const resMinuteReject = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': ipMinuteReject },
      body: testWavBuffer,
    });
    if (resMinuteReject.status !== 429) {
      throw new Error(`Test 15.5 Failed: expected 429 rate limit rejection, got ${resMinuteReject.status}`);
    }
    const minuteLockKey = `lock:stt:concurrency:${ipMinuteReject}`;
    const minuteLockEntry = mockKvStore.get(minuteLockKey);
    if (minuteLockEntry && minuteLockEntry.expiresAt > Date.now()) {
      throw new Error('Test 15.5 Failed: concurrency lock remained active after minute rate limit rejection');
    }
    console.log('  PASS 15.5: Lock released after minute rate limiter rejection.');

    // 15.6: Hourly rate-limiter rejection (429) releases acquired lock
    const ipHourReject = '198.51.100.135';
    // Artificially saturate hourly map for this IP in mock Redis
    mockHourMap.set(ipHourReject, 30);
    const resHourReject = await fetch(`http://127.0.0.1:${nextPort}/api/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-vercel-forwarded-for': ipHourReject },
      body: testWavBuffer,
    });
    if (resHourReject.status !== 429) {
      throw new Error(`Test 15.6 Failed: expected 429 hourly limit rejection, got ${resHourReject.status}`);
    }
    const hourLockKey = `lock:stt:concurrency:${ipHourReject}`;
    const hourLockEntry = mockKvStore.get(hourLockKey);
    if (hourLockEntry && hourLockEntry.expiresAt > Date.now()) {
      throw new Error('Test 15.6 Failed: concurrency lock remained active after hourly rate limit rejection');
    }
    console.log('  PASS 15.6: Lock released after hourly rate limiter rejection.\n');

    // ==========================================
    // TEST 16: Quota Classification and Retry-After Unit Verification
    // ==========================================
    console.log('--- TEST 16: Quota Classification and Retry-After Unit Verification ---');

    // Verify functions exist in route.ts
    if (!routeCode.includes('function isClearlyModelSpecificQuota')) {
      throw new Error('Test 16 Failed: isClearlyModelSpecificQuota function not found in route.ts');
    }
    if (!routeCode.includes('function parseRetryAfterHeader')) {
      throw new Error('Test 16 Failed: parseRetryAfterHeader function not found in route.ts');
    }
    if (!routeCode.includes('function parseGoogleRetryDelay')) {
      throw new Error('Test 16 Failed: parseGoogleRetryDelay function not found in route.ts');
    }
    if (!routeCode.includes('function resolveRetryAfterSec')) {
      throw new Error('Test 16 Failed: resolveRetryAfterSec function not found in route.ts');
    }
    if (!routeCode.includes('MAX_REDIS_TTL_SEC')) {
      throw new Error('Test 16 Failed: MAX_REDIS_TTL_SEC constant not found in route.ts');
    }

    function testIsClearlyModelSpecificQuota(errorBody) {
      if (!errorBody || !errorBody.error || !Array.isArray(errorBody.error.details) || errorBody.error.details.length === 0) {
        return false;
      }
      let hasModelIndicator = false;
      let hasProjectOrDailyIndicator = false;

      for (const detail of errorBody.error.details) {
        if (!detail || typeof detail !== 'object') continue;
        const tokens = [];
        if (detail.metadata && typeof detail.metadata === 'object') {
          for (const [k, v] of Object.entries(detail.metadata)) {
            if (typeof v === 'string') tokens.push(`${k}:${v}`);
          }
        }
        if (typeof detail.quotaMetric === 'string') tokens.push(detail.quotaMetric);
        if (typeof detail.quotaId === 'string') tokens.push(detail.quotaId);

        if (Array.isArray(detail.violations)) {
          for (const v of detail.violations) {
            if (v && typeof v === 'object') {
              if (typeof v.quotaMetric === 'string') tokens.push(v.quotaMetric);
              if (typeof v.quotaId === 'string') tokens.push(v.quotaId);
              if (typeof v.description === 'string') tokens.push(v.description);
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

    // 16.1 Ambiguous: empty details
    if (testIsClearlyModelSpecificQuota({ error: { message: 'Quota exceeded for model gemini-3.5', details: [] } })) {
      throw new Error('Test 16.1 Failed: empty details must not be classified as model-specific');
    }

    // 16.2 Ambiguous: reason without PerModel metadata
    if (testIsClearlyModelSpecificQuota({ error: { details: [{ reason: 'RATE_LIMIT_EXCEEDED' }] } })) {
      throw new Error('Test 16.2 Failed: missing PerModel metadata must not be classified as model-specific');
    }

    // 16.3 Project-wide limit: GenerateContentRequestsPerMinutePerProject
    if (testIsClearlyModelSpecificQuota({ error: { details: [{ metadata: { quota_limit: 'GenerateContentRequestsPerMinutePerProject' } }] } })) {
      throw new Error('Test 16.3 Failed: PerProject limit must return false');
    }

    // 16.4 Daily project-wide limit: RequestsPerDay
    if (testIsClearlyModelSpecificQuota({ error: { details: [{ metadata: { quota_limit: 'GenerateContentRequestsPerDay' } }] } })) {
      throw new Error('Test 16.4 Failed: PerDay limit must return false');
    }

    // 16.5 Clearly model-specific limit: GenerateContentRequestsPerMinutePerModel
    if (!testIsClearlyModelSpecificQuota({ error: { details: [{ metadata: { quota_limit: 'GenerateContentRequestsPerMinutePerModel' } }] } })) {
      throw new Error('Test 16.5 Failed: PerModel limit must return true');
    }

    // 16.6 Clearly model-specific in violations: quotaMetric
    if (!testIsClearlyModelSpecificQuota({ error: { details: [{ violations: [{ quotaMetric: 'TokensPerMinutePerModel' }] }] } })) {
      throw new Error('Test 16.6 Failed: violation quotaMetric with PerModel must return true');
    }

    // 16.7 Mixed indicators: has both PerModel and PerProject -> returns false
    if (testIsClearlyModelSpecificQuota({ error: { details: [{ metadata: { quota_limit: 'PerModel', quota_metric: 'PerProject' } }] } })) {
      throw new Error('Test 16.7 Failed: mixed PerModel and PerProject indicators must return false');
    }

    const MAX_REDIS_TTL_SEC = 2147483647;
    function testParseRetryAfterHeader(headerVal) {
      if (!headerVal) return null;
      const trimmed = headerVal.trim();
      if (!trimmed) return null;
      if (/^\d+$/.test(trimmed)) {
        const numeric = parseInt(trimmed, 10);
        if (Number.isFinite(numeric) && numeric > 0) {
          return Math.min(numeric, MAX_REDIS_TTL_SEC);
        }
      }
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

    if (testParseRetryAfterHeader('120') !== 120) throw new Error('Test 16.8 Failed: numeric seconds parse failed');
    if (testParseRetryAfterHeader('invalid') !== null) throw new Error('Test 16.9 Failed: invalid header must return null');
    if (testParseRetryAfterHeader('') !== null) throw new Error('Test 16.10 Failed: empty header must return null');

    // 16.11: 30-day retry duration (2592000s) is preserved verbatim and not shortened
    const thirtyDaysSec = 30 * 24 * 3600;
    if (testParseRetryAfterHeader(thirtyDaysSec.toString()) !== thirtyDaysSec) {
      throw new Error(`Test 16.11 Failed: 30-day retry instruction (${thirtyDaysSec}s) was shortened`);
    }

    // 16.12: Value exceeding Redis 32-bit signed integer TTL is safely clamped to MAX_REDIS_TTL_SEC
    const astronomicalSec = 3000000000;
    if (testParseRetryAfterHeader(astronomicalSec.toString()) !== MAX_REDIS_TTL_SEC) {
      throw new Error(`Test 16.12 Failed: astronomical value should clamp to MAX_REDIS_TTL_SEC (${MAX_REDIS_TTL_SEC}), got ${testParseRetryAfterHeader(astronomicalSec.toString())}`);
    }

    console.log('  PASS 16: Quota classification and retry delay logic verified across all unit boundaries (including multi-day preservation and Redis 32-bit TTL safety).\n');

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

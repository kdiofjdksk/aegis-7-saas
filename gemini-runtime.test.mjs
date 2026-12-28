import assert from 'node:assert/strict';
import test from 'node:test';
import { GeminiRuntime, withDeterministicFallback } from './gemini-runtime.mjs';

const responseSchema = { type: 'object', properties: { result: { type: 'string' } }, required: ['result'] };
const successBody = {
  status: 'completed',
  steps: [{ type: 'model_output', content: [{ type: 'text', text: '{"result":"ok"}' }] }]
};
const jsonResponse = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers });
const generateOptions = {
  apiKey: 'test-secret',
  model: 'gemini-4-hydrogen',
  systemInstruction: 'system rules',
  prompt: 'test prompt',
  responseSchema,
  parseResponse: JSON.parse
};

test('uses the Hydrogen Interactions API request contract and caches valid JSON by SHA-256 input digest', async () => {
  let requests = 0;
  let request;
  const runtime = new GeminiRuntime({
    fetchImpl: async (url, options) => {
      requests += 1;
      request = { url, options, body: JSON.parse(options.body) };
      return jsonResponse(200, successBody);
    }
  });

  const first = await runtime.generate(generateOptions);
  const second = await runtime.generate(generateOptions);

  assert.deepEqual(first, { result: 'ok' });
  assert.deepEqual(second, first);
  assert.equal(requests, 1);
  assert.equal(request.url, 'https://generativelanguage.googleapis.com/v1beta/interactions');
  assert.equal(request.options.headers['x-goog-api-key'], 'test-secret');
  assert.equal(request.body.model, 'gemini-4-hydrogen');
  assert.equal(request.body.generation_config.thinking_level, 'medium');
  assert.equal(request.body.generation_config.max_output_tokens, 8192);
  assert.equal(request.body.store, false);
  assert.deepEqual(request.body.cache_control, { mode: 'off' });
  assert.deepEqual(request.body.response_format, {
    type: 'text',
    mime_type: 'application/json',
    schema: responseSchema
  });
});

test('retries minute quota and server errors with exponential backoff and jitter, up to two retries', async () => {
  const statuses = [
    jsonResponse(429, { error: { status: 'RESOURCE_EXHAUSTED', message: 'Requests per minute exceeded.' } }),
    jsonResponse(503, { error: { status: 'UNAVAILABLE', message: 'Try again.' } }),
    jsonResponse(200, successBody)
  ];
  const delays = [];
  let clock = 0;
  const runtime = new GeminiRuntime({
    timeoutMs: 10_000,
    fetchImpl: async () => statuses.shift(),
    sleep: async milliseconds => { delays.push(milliseconds); clock += milliseconds; },
    random: () => 0,
    now: () => clock
  });

  await runtime.generate(generateOptions);

  assert.deepEqual(delays, [250, 500]);
  assert.equal(statuses.length, 0);
});

test('daily quota opens a circuit and prevents subsequent provider calls', async () => {
  let requests = 0;
  const runtime = new GeminiRuntime({
    fetchImpl: async () => {
      requests += 1;
      return jsonResponse(429, { error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded per day.' } });
    }
  });

  await assert.rejects(runtime.generate(generateOptions), error => error.providerCode === 'daily_quota');
  await assert.rejects(runtime.generate(generateOptions), error => error.providerCode === 'circuit_open_daily_quota');
  assert.equal(requests, 1);
});

test('payment and authorization failures open the circuit without retrying', async () => {
  for (const status of [402, 403]) {
    let requests = 0;
    const runtime = new GeminiRuntime({
      fetchImpl: async () => {
        requests += 1;
        return jsonResponse(status, { error: { status: 'PERMISSION_DENIED', message: 'Access denied.' } });
      }
    });

    await assert.rejects(runtime.generate(generateOptions), error => error.providerStatus === status);
    await assert.rejects(runtime.generate(generateOptions), error => error.providerCode.startsWith('circuit_open_'));
    assert.equal(requests, 1);
  }
});

test('unknown 429 responses are not retried as minute quota', async () => {
  let requests = 0;
  const runtime = new GeminiRuntime({
    fetchImpl: async () => {
      requests += 1;
      return jsonResponse(429, { error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded.' } });
    }
  });

  await assert.rejects(runtime.generate(generateOptions), error => error.providerStatus === 429);
  assert.equal(requests, 1);
});

test('does not retry network failures', async () => {
  let requests = 0;
  const runtime = new GeminiRuntime({
    fetchImpl: async () => {
      requests += 1;
      throw new TypeError('network failure');
    }
  });

  await assert.rejects(runtime.generate(generateOptions), error => error.providerCode === 'network_error');
  assert.equal(requests, 1);
});

test('enforces the single total timeout without retries', async () => {
  let requests = 0;
  const runtime = new GeminiRuntime({
    timeoutMs: 5,
    fetchImpl: async (url, { signal }) => {
      requests += 1;
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
  });

  await assert.rejects(runtime.generate(generateOptions), error => error.providerCode === 'timeout');
  assert.equal(requests, 1);
});

test('turns exhausted provider 5xx failures into a deterministic result', async () => {
  let requests = 0;
  const runtime = new GeminiRuntime({
    fetchImpl: async () => {
      requests += 1;
      return jsonResponse(503, { error: { status: 'UNAVAILABLE', message: 'Unavailable.' } });
    },
    sleep: async () => {},
    random: () => 0
  });
  let failureStatus;

  const dossier = await withDeterministicFallback({
    runGemini: () => runtime.generate(generateOptions),
    fallback: () => ({ engineUsed: 'deterministic' }),
    onFailure: error => { failureStatus = error.providerStatus; }
  });

  assert.equal(requests, 3);
  assert.equal(failureStatus, 503);
  assert.deepEqual(dossier, { engineUsed: 'deterministic' });
});

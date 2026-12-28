import assert from 'node:assert/strict';
import test from 'node:test';
import { GeminiRuntime } from './gemini-runtime.mjs';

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
const providerFailure = (status, message, code = 'INVALID_ARGUMENT') =>
  jsonResponse(status, { error: { status: code, message } });

test('builds a Hydrogen Interactions request without caching or prohibited thinking options', async () => {
  let request;
  const runtime = new GeminiRuntime({
    fetchImpl: async (url, options) => {
      request = { url, options, body: JSON.parse(options.body) };
      return jsonResponse(200, successBody);
    }
  });

  assert.deepEqual(await runtime.generate(generateOptions), { result: 'ok' });
  assert.equal(request.url, 'https://generativelanguage.googleapis.com/v1beta/interactions');
  assert.equal(request.options.headers['x-goog-api-key'], 'test-secret');
  assert.equal(request.body.model, 'gemini-4-hydrogen');
  assert.equal(request.body.generation_config.thinking_level, 'medium');
  assert.equal(request.body.generation_config.max_output_tokens, 8192);
  assert.equal(request.body.thinking_budget, undefined);
  assert.equal(request.body.generation_config.thinking_budget, undefined);
  assert.notEqual(request.body.generation_config.thinking_level, 'minimal');
  assert.equal(request.body.cache_control, undefined);
  assert.equal(request.body.store, false);
  assert.equal(request.body.response_format.mime_type, 'application/json');
});

test('adapts a specifically rejected optional parameter without retrying generic 400 errors', async () => {
  let requests = 0;
  let adaptedBody;
  const runtime = new GeminiRuntime({
    fetchImpl: async (url, options) => {
      requests += 1;
      if (requests === 1) return providerFailure(400, "Unknown field 'thinking_level'.");
      adaptedBody = JSON.parse(options.body);
      return jsonResponse(200, successBody);
    }
  });

  assert.deepEqual(await runtime.generate(generateOptions), { result: 'ok' });
  assert.equal(requests, 2);
  assert.equal(adaptedBody.generation_config.thinking_level, undefined);

  requests = 0;
  const genericRuntime = new GeminiRuntime({
    fetchImpl: async () => {
      requests += 1;
      return providerFailure(400, 'Invalid request payload.');
    }
  });
  await assert.rejects(genericRuntime.generate(generateOptions), error => error.providerStatus === 400);
  assert.equal(requests, 1);
});

test('does not retry 402, 403, or 404; opens a 15-minute circuit for 402/403', async () => {
  for (const status of [402, 403, 404]) {
    let requests = 0;
    const runtime = new GeminiRuntime({
      fetchImpl: async () => {
        requests += 1;
        return providerFailure(status, 'Provider rejected the request.', 'PERMISSION_DENIED');
      }
    });

    await assert.rejects(runtime.generate(generateOptions), error => error.providerStatus === status);
    if (status === 402 || status === 403) {
      await assert.rejects(runtime.generate(generateOptions), error => error.providerCode.startsWith('circuit_open_'));
    }
    assert.equal(requests, 1);
  }
});

test('daily 429 PerDay or limit: 0 opens a circuit without retry', async () => {
  for (const message of ['Quota exceeded PerDay.', 'Quota exceeded; limit: 0.']) {
    let requests = 0;
    const runtime = new GeminiRuntime({
      fetchImpl: async () => {
        requests += 1;
        return providerFailure(429, message, 'RESOURCE_EXHAUSTED');
      }
    });

    await assert.rejects(runtime.generate(generateOptions), error => error.providerCode === 'daily_quota');
    await assert.rejects(runtime.generate(generateOptions), error => error.providerCode === 'circuit_open_daily_quota');
    assert.equal(requests, 1);
  }
});

test('retries minute 429, 408, and 5xx up to two times with bounded jitter', async () => {
  for (const firstResponse of [
    providerFailure(429, 'Requests per minute exceeded.', 'RESOURCE_EXHAUSTED'),
    providerFailure(408, 'Request timed out.'),
    providerFailure(503, 'Service unavailable.', 'UNAVAILABLE')
  ]) {
    let requests = 0;
    let clock = 0;
    const delays = [];
    const statuses = [firstResponse, jsonResponse(200, successBody)];
    const runtime = new GeminiRuntime({
      timeoutMs: 10_000,
      fetchImpl: async () => {
        requests += 1;
        return statuses.shift();
      },
      sleep: async milliseconds => {
        delays.push(milliseconds);
        clock += milliseconds;
      },
      random: () => 0,
      now: () => clock
    });

    assert.deepEqual(await runtime.generate(generateOptions), { result: 'ok' });
    assert.equal(requests, 2);
    assert.equal(delays.length, 1);
    assert.ok(delays[0] >= 250 && delays[0] < 500);
  }
});

test('retries timeouts within the overall timeout budget', async () => {
  let requests = 0;
  let clock = 0;
  const runtime = new GeminiRuntime({
    timeoutMs: 10_000,
    fetchImpl: async () => {
      requests += 1;
      if (requests < 3) throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
      return jsonResponse(200, successBody);
    },
    sleep: async milliseconds => { clock += milliseconds; },
    random: () => 0,
    now: () => clock
  });

  assert.deepEqual(await runtime.generate(generateOptions), { result: 'ok' });
  assert.equal(requests, 3);
});

test('applies no more than two retries when every provider attempt fails', async () => {
  let requests = 0;
  const runtime = new GeminiRuntime({
    fetchImpl: async () => {
      requests += 1;
      return providerFailure(503, 'Service unavailable.', 'UNAVAILABLE');
    },
    sleep: async () => {},
    random: () => 0
  });

  await assert.rejects(runtime.generate(generateOptions), error => error.providerStatus === 503);
  assert.equal(requests, 3);
});

test('uses a SHA-256 keyed 24-hour cache and differentiates original case identity', async () => {
  let requests = 0;
  let clock = 1;
  const runtime = new GeminiRuntime({
    fetchImpl: async () => {
      requests += 1;
      return jsonResponse(200, successBody);
    },
    now: () => clock
  });

  await runtime.generate({ ...generateOptions, cacheIdentity: 'case-a' });
  await runtime.generate({ ...generateOptions, cacheIdentity: 'case-a' });
  await runtime.generate({ ...generateOptions, cacheIdentity: 'case-b' });
  assert.equal(requests, 2);
  clock += 24 * 60 * 60_000;
  await runtime.generate({ ...generateOptions, cacheIdentity: 'case-a' });
  assert.equal(requests, 3);
});

test('deduplicates concurrent identical provider requests', async () => {
  let requests = 0;
  let finishRequest;
  const runtime = new GeminiRuntime({
    fetchImpl: async () => {
      requests += 1;
      return new Promise(resolve => {
        finishRequest = () => resolve(jsonResponse(200, successBody));
      });
    }
  });

  const first = runtime.generate(generateOptions);
  const second = runtime.generate(generateOptions);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests, 1);
  finishRequest();
  assert.deepEqual(await Promise.all([first, second]), [{ result: 'ok' }, { result: 'ok' }]);
});

test('enforces server-side RPM and RPD counters', async () => {
  let requests = 0;
  const runtime = new GeminiRuntime({
    rpmLimit: 1,
    rpdLimit: 2,
    fetchImpl: async () => {
      requests += 1;
      return jsonResponse(200, successBody);
    }
  });

  await runtime.generate(generateOptions);
  await assert.rejects(runtime.generate({ ...generateOptions, prompt: 'different' }), error => error.providerCode === 'rpm_limit');
  assert.equal(requests, 1);

  const dailyRuntime = new GeminiRuntime({
    rpmLimit: 10,
    rpdLimit: 1,
    fetchImpl: async () => {
      requests += 1;
      return jsonResponse(200, successBody);
    }
  });
  await dailyRuntime.generate(generateOptions);
  await assert.rejects(dailyRuntime.generate({ ...generateOptions, prompt: 'another case' }), error => error.providerCode === 'rpd_limit');
  assert.equal(requests, 2);
});

test('bounds concurrent Gemini calls with a semaphore', async () => {
  let active = 0;
  let maximumActive = 0;
  const runtime = new GeminiRuntime({
    concurrency: 1,
    fetchImpl: async () => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active -= 1;
      return jsonResponse(200, successBody);
    }
  });

  await Promise.all([
    runtime.generate({ ...generateOptions, prompt: 'one' }),
    runtime.generate({ ...generateOptions, prompt: 'two' })
  ]);
  assert.equal(maximumActive, 1);
});

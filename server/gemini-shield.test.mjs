import assert from 'node:assert/strict';
import test from 'node:test';
import { containsLuhnCardNumber, GeminiShield } from './gemini-shield.mjs';
import { GeminiRuntime } from '../gemini-runtime.mjs';

const user = { id: 'user-1', plan: 'pro', active: true };
const caseData = {
  orderId: 'ORDER-PRIVATE-42',
  network: 'Visa',
  reason: '13.1',
  amount: 249,
  currency: 'EUR',
  deadline: '2027-01-15',
  orderDate: '2026-12-10',
  deliveryDate: '',
  carrier: 'Colissimo',
  trackingNumber: 'TRACK-PRIVATE-42',
  customerCommunications: 'Contact Alice Martin : alice@example.com, +33 6 12 34 56 78, 12 rue des Lilas.',
  evidence: [{ label: 'Échange client', present: true, value: 'Commande ORDER-PRIVATE-42 suivie TRACK-PRIVATE-42' }]
};
const makeFallback = safeCase => ({ orderId: safeCase.orderId, communications: safeCase.customerCommunications });
const userRuntime = { generate: async () => ({}) };

test('rejects Luhn-valid PAN values, including digit groups separated by spaces', async () => {
  const pan = '4111 1111 1111 1111';
  assert.equal(containsLuhnCardNumber({ evidence: [{ value: pan }] }), true);
  const shield = new GeminiShield({ runtime: userRuntime, apiKey: 'secret' });
  let called = false;
  await assert.rejects(shield.generate({
    caseData: { ...caseData, customerCommunications: `Carte ${pan}` },
    user,
    fallback: makeFallback,
    runGemini: async () => { called = true; }
  }), error => error.status === 400);
  assert.equal(called, false);
});

test('masks CVV and anonymizes personal information and order references before Gemini, then restores safe tokens locally', async () => {
  const shield = new GeminiShield({ runtime: userRuntime, apiKey: 'test-secret' });
  let outboundCase;
  const result = await shield.generate({
    caseData: {
      ...caseData,
      customerCommunications: `${caseData.customerCommunications} CVV: 123`
    },
    user,
    fallback: makeFallback,
    runGemini: async options => {
      outboundCase = options.caseData;
      return {
        orderId: options.caseData.orderId,
        trackingNumber: options.caseData.trackingNumber,
        evidenceValue: options.caseData.evidence[0].value,
        communications: options.caseData.customerCommunications
      };
    }
  });

  const sent = JSON.stringify(outboundCase);
  for (const privateValue of ['ORDER-PRIVATE-42', 'TRACK-PRIVATE-42', 'Alice Martin', 'alice@example.com', '+33 6 12 34 56 78', '12 rue des Lilas', '123']) {
    assert.equal(sent.includes(privateValue), false, `outbound request contained ${privateValue}`);
  }
  assert.match(sent, /\[MASQUÉ\]/);
  assert.equal(result.orderId, 'ORDER-PRIVATE-42');
  assert.equal(result.trackingNumber, 'TRACK-PRIVATE-42');
  assert.match(result.evidenceValue, /ORDER-PRIVATE-42/);
  assert.match(result.evidenceValue, /TRACK-PRIVATE-42/);
  assert.match(result.communications, /Alice Martin/);
  assert.doesNotMatch(result.communications, /CVV\s*:\s*123/);
  assert.equal(result.engineUsed, undefined);
});

test('unpaid and unauthenticated callers always use deterministic output without calling Gemini', async () => {
  const shield = new GeminiShield({ runtime: userRuntime, apiKey: 'test-secret' });
  for (const unpaidUser of [null, { id: 'user-free', plan: 'free' }]) {
    let called = false;
    const result = await shield.generate({
      caseData,
      user: unpaidUser,
      fallback: makeFallback,
      runGemini: async () => { called = true; return {}; }
    });
    assert.equal(called, false);
    assert.equal(result.engineUsed, 'deterministic_fallback');
    assert.equal(result.fallbackReason, 'plan_not_paid');
  }
});

test('missing Gemini key returns a complete deterministic fallback without an API call', async () => {
  const shield = new GeminiShield({ runtime: userRuntime });
  let called = false;
  const result = await shield.generate({
    caseData,
    user,
    fallback: makeFallback,
    runGemini: async () => { called = true; return {}; }
  });

  assert.equal(called, false);
  assert.equal(result.engineUsed, 'deterministic_fallback');
  assert.equal(result.fallbackReason, 'missing_api_key');
  assert.equal(result.orderId, caseData.orderId);
});

test('paid users have a per-user 15-second generation cooldown', async () => {
  const shield = new GeminiShield({ runtime: userRuntime, apiKey: 'test-secret' });
  let calls = 0;
  const options = {
    caseData,
    user,
    fallback: makeFallback,
    runGemini: async () => { calls += 1; return { result: 'ok' }; }
  };

  assert.deepEqual(await shield.generate(options), { result: 'ok' });
  const second = await shield.generate(options);
  assert.equal(calls, 1);
  assert.equal(second.engineUsed, 'deterministic_fallback');
  assert.equal(second.fallbackReason, 'user_cooldown');
});

test('passes supported model options through and normalizes prohibited thinking levels', async () => {
  const shield = new GeminiShield({
    runtime: userRuntime,
    apiKey: 'test-secret',
    model: 'gemini-4-hydrogen',
    thinkingLevel: 'minimal',
    maxOutputTokens: 4096,
    timeoutMs: 21_000
  });
  let generationOptions;
  await shield.generate({
    caseData,
    user: { id: 'user-options', plan: 'starter' },
    fallback: makeFallback,
    runGemini: async options => {
      generationOptions = options;
      return { result: 'ok' };
    }
  });

  assert.equal(generationOptions.model, 'gemini-4-hydrogen');
  assert.equal(generationOptions.thinkingLevel, 'medium');
  assert.equal(generationOptions.maxOutputTokens, 4096);
  assert.equal(generationOptions.timeoutMs, 21_000);
});

test('provider failures and invalid model JSON return deterministic fallback data', async () => {
  const runtime = new GeminiRuntime({
    fetchImpl: async () => new Response(JSON.stringify({
      status: 'completed',
      output_text: 'not valid json'
    }), { status: 200 })
  });
  const shield = new GeminiShield({ runtime, apiKey: 'test-secret' });
  const result = await shield.generate({
    caseData,
    user: { id: 'user-invalid-json', plan: 'pro' },
    fallback: makeFallback,
    runGemini: options => runtime.generate({
      apiKey: options.apiKey,
      model: options.model,
      systemInstruction: 'system',
      prompt: JSON.stringify(options.caseData),
      responseSchema: { type: 'object' },
      cacheIdentity: options.cacheIdentity
    })
  });

  assert.equal(result.engineUsed, 'deterministic_fallback');
  assert.equal(result.fallbackReason, 'invalid_response');
  assert.equal(result.orderId, caseData.orderId);
});

test('exhausted provider 503 becomes a deterministic fallback instead of a provider error', async () => {
  let requests = 0;
  const runtime = new GeminiRuntime({
    fetchImpl: async () => {
      requests += 1;
      return new Response(JSON.stringify({
        error: { status: 'UNAVAILABLE', message: 'Temporary provider outage.' }
      }), { status: 503 });
    },
    sleep: async () => {},
    random: () => 0
  });
  const shield = new GeminiShield({ runtime, apiKey: 'test-secret' });
  const result = await shield.generate({
    caseData,
    user: { id: 'user-503', plan: 'pro' },
    fallback: makeFallback,
    runGemini: options => runtime.generate({
      apiKey: options.apiKey,
      model: options.model,
      systemInstruction: 'system',
      prompt: JSON.stringify(options.caseData),
      responseSchema: { type: 'object' },
      cacheIdentity: options.cacheIdentity
    })
  });

  assert.equal(requests, 3);
  assert.equal(result.engineUsed, 'deterministic_fallback');
  assert.equal(result.fallbackReason, 'UNAVAILABLE');
  assert.equal(result.orderId, caseData.orderId);
});

test('scrubs CVV from deterministic fallback instead of restoring it', async () => {
  const shield = new GeminiShield({ runtime: userRuntime });
  const result = await shield.generate({
    caseData: { ...caseData, customerCommunications: 'CVV: 123' },
    fallback: makeFallback
  });
  assert.equal(result.communications, 'CVV: [MASQUÉ]');
});

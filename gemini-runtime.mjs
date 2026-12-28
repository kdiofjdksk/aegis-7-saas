import { createHash } from 'node:crypto';

const endpoint = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const cacheLifetimeMs = 60_000;
const cacheMaxEntries = 100;
const quotaDayCircuitMs = 24 * 60 * 60_000;
const configurationCircuitMs = 5 * 60_000;

function providerError(status, code, message) {
  const error = new Error(message || 'Gemini interaction failed.');
  error.providerStatus = status;
  error.providerCode = code || 'UNKNOWN';
  return error;
}

function providerDetails(body) {
  const error = body?.error;
  const detailText = Array.isArray(error?.details)
    ? error.details.map(detail => JSON.stringify(detail)).join(' ')
    : '';
  return {
    code: typeof error?.status === 'string' ? error.status : 'UNKNOWN',
    message: [error?.message, detailText].filter(value => typeof value === 'string').join(' ')
  };
}

function isDailyQuota(message) {
  return /\b(?:per[\s_-]*day|daily|day[\s_-]*(?:quota|limit)|quota[\s_-]*per[\s_-]*day)\b/i.test(message);
}

function isMinuteQuota(message) {
  return /\b(?:per[\s_-]*(?:minute|min)|minute[\s_-]*(?:quota|limit)|perminute)\b/i.test(message);
}

function retryAfterMs(response, now) {
  const value = response.headers.get('retry-after');
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? 0 : Math.max(0, date - now);
}

function outputText(payload) {
  if (typeof payload?.output_text === 'string' && payload.output_text.trim()) {
    return payload.output_text.trim();
  }
  const blocks = Array.isArray(payload?.steps)
    ? payload.steps
      .filter(step => step?.type === 'model_output')
      .flatMap(step => Array.isArray(step.content) ? step.content : [])
    : [];
  const text = blocks
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim();
  if (!text) throw providerError(0, 'empty_response', 'Gemini returned no model output.');
  return text;
}

export async function withDeterministicFallback({ runGemini, fallback, onFailure }) {
  try {
    return await runGemini();
  } catch (error) {
    onFailure(error);
    return fallback();
  }
}

export class GeminiRuntime {
  constructor({
    fetchImpl = globalThis.fetch,
    timeoutMs = 22_000,
    maxRetries = 2,
    sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
    random = Math.random,
    now = Date.now
  } = {}) {
    if (typeof fetchImpl !== 'function') throw new TypeError('A fetch implementation is required.');
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.maxRetries = maxRetries;
    this.sleep = sleep;
    this.random = random;
    this.now = now;
    this.cache = new Map();
    this.circuit = { openUntil: 0, code: '' };
  }

  async generate({ apiKey, model, systemInstruction, prompt, responseSchema, parseResponse = JSON.parse }) {
    if (!apiKey) throw providerError(0, 'missing_api_key', 'Gemini API key is not configured.');

    const requestBody = {
      model,
      system_instruction: systemInstruction,
      input: prompt,
      generation_config: {
        thinking_level: 'medium',
        max_output_tokens: 8192
      },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: responseSchema
      },
      store: false,
      cache_control: { mode: 'off' }
    };
    const cacheKey = createHash('sha256').update(JSON.stringify(requestBody)).digest('hex');
    const cached = this.getCached(cacheKey);
    if (cached !== undefined) return structuredClone(cached);

    const now = this.now();
    if (this.circuit.openUntil > now) {
      throw providerError(0, `circuit_open_${this.circuit.code.toLowerCase()}`, 'Gemini circuit breaker is open.');
    }
    this.circuit = { openUntil: 0, code: '' };

    const deadline = now + this.timeoutMs;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      const remainingMs = deadline - this.now();
      if (remainingMs <= 0) throw providerError(0, 'timeout', 'Gemini request timed out.');

      let response;
      try {
        response = await this.fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': apiKey
          },
          body: JSON.stringify(requestBody),
          signal: AbortSignal.timeout(remainingMs)
        });
      } catch (error) {
        throw providerError(0, error?.name === 'TimeoutError' ? 'timeout' : 'network_error', 'Gemini request could not be completed.');
      }

      let responseBody;
      try {
        responseBody = await response.json();
      } catch {
        responseBody = null;
      }

      if (!response.ok) {
        const details = providerDetails(responseBody);
        const dailyQuota = response.status === 429 && isDailyQuota(details.message);
        if (response.status === 402 || response.status === 403 || dailyQuota) {
          const cooldownMs = dailyQuota ? quotaDayCircuitMs : configurationCircuitMs;
          this.circuit = { openUntil: this.now() + cooldownMs, code: dailyQuota ? 'DAILY_QUOTA' : details.code };
          throw providerError(response.status, dailyQuota ? 'daily_quota' : details.code, details.message);
        }

        const retryable = response.status >= 500 && response.status <= 599
          || response.status === 429 && isMinuteQuota(details.message);
        if (!retryable || attempt >= this.maxRetries) {
          throw providerError(response.status, details.code, details.message);
        }

        const backoffMs = 250 * (2 ** attempt);
        const jitterMs = Math.floor(this.random() * 250);
        const delayMs = Math.max(backoffMs, retryAfterMs(response, this.now())) + jitterMs;
        if (delayMs >= deadline - this.now()) {
          throw providerError(response.status, details.code, details.message);
        }
        await this.sleep(delayMs);
        continue;
      }

      if (responseBody?.status !== 'completed') {
        throw providerError(0, 'incomplete_response', 'Gemini interaction did not complete.');
      }
      let parsed;
      try {
        parsed = parseResponse(outputText(responseBody));
      } catch (error) {
        if (error?.providerCode) throw error;
        throw providerError(0, 'invalid_response', 'Gemini returned an invalid structured response.');
      }

      this.setCached(cacheKey, parsed);
      return structuredClone(parsed);
    }

    throw providerError(0, 'request_failed', 'Gemini request failed.');
  }

  getCached(key) {
    const cached = this.cache.get(key);
    if (!cached) return undefined;
    if (cached.expiresAt <= this.now()) {
      this.cache.delete(key);
      return undefined;
    }
    return cached.value;
  }

  setCached(key, value) {
    for (const [cacheKey, entry] of this.cache) {
      if (entry.expiresAt <= this.now()) this.cache.delete(cacheKey);
    }
    if (this.cache.size >= cacheMaxEntries) {
      this.cache.delete(this.cache.keys().next().value);
    }
    this.cache.set(key, { value: structuredClone(value), expiresAt: this.now() + cacheLifetimeMs });
  }
}

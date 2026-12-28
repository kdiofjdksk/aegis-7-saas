import { createHash } from 'node:crypto';

const endpoint = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const cacheLifetimeMs = 24 * 60 * 60_000;
const cacheMaxEntries = 500;
const circuitCooldownMs = 15 * 60_000;
const rpmWindowMs = 60_000;
const rpdWindowMs = 24 * 60 * 60_000;

function providerError(status, code, message = 'Gemini interaction failed.') {
  const error = new Error(message);
  error.providerStatus = status;
  error.providerCode = code || 'UNKNOWN';
  return error;
}

function providerDetails(body) {
  const error = body?.error;
  const detailText = Array.isArray(error?.details)
    ? error.details.map(detail => JSON.stringify(detail)).join(' ')
    : '';
  const providerCode = typeof error?.status === 'string' && /^[A-Z_]{1,40}$/.test(error.status)
    ? error.status
    : 'UNKNOWN';
  return {
    code: providerCode,
    message: [error?.message, detailText].filter(value => typeof value === 'string').join(' ')
  };
}

function isDailyQuota(message) {
  return /\b(?:per[\s_-]*day|daily|day[\s_-]*(?:quota|limit)|quota[\s_-]*per[\s_-]*day)\b/i.test(message)
    || /["']?limit["']?\s*[:=]\s*0\b/i.test(message);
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
  if (typeof payload?.output_text === 'string' && payload.output_text.trim()) return payload.output_text.trim();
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
  if (!text) throw providerError(0, 'empty_response');
  return text;
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function adaptOptionalRequest(requestBody, message) {
  if (!/\b(?:unknown|unsupported|not supported|invalid|unrecognized|unexpected|not allowed)\b/i.test(message)) return null;
  const next = structuredClone(requestBody);
  const lowerMessage = message.toLowerCase();
  if (lowerMessage.includes('thinking_level') && next.generation_config?.thinking_level) {
    delete next.generation_config.thinking_level;
  } else if (lowerMessage.includes('max_output_tokens') && next.generation_config?.max_output_tokens) {
    delete next.generation_config.max_output_tokens;
  } else if (lowerMessage.includes('generation_config') && next.generation_config) {
    delete next.generation_config;
  } else if (lowerMessage.includes('schema') && next.response_format?.schema) {
    delete next.response_format.schema;
  } else if (lowerMessage.includes('response_format') && next.response_format) {
    delete next.response_format;
  } else if (lowerMessage.includes('store') && next.store === false) {
    delete next.store;
  } else {
    return null;
  }
  return next;
}

class Semaphore {
  constructor(limit, queueLimit) {
    this.limit = limit;
    this.queueLimit = queueLimit;
    this.active = 0;
    this.queue = [];
  }

  async acquire(timeoutMs) {
    if (this.active < this.limit) {
      this.active += 1;
      return this.releaseHandle();
    }
    if (this.queue.length >= this.queueLimit) throw providerError(0, 'concurrency_limit');
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.queue = this.queue.filter(entry => entry !== waiter);
          reject(providerError(0, 'timeout'));
        }, timeoutMs)
      };
      this.queue.push(waiter);
    });
  }

  releaseHandle() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) {
        clearTimeout(next.timer);
        next.resolve(this.releaseHandle());
      } else {
        this.active -= 1;
      }
    };
  }
}

export class GeminiRuntime {
  constructor({
    fetchImpl = globalThis.fetch,
    timeoutMs = 21_000,
    maxRetries = 2,
    rpmLimit = 10,
    rpdLimit = 500,
    concurrency = 3,
    queueLimit = 100,
    sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
    random = Math.random,
    now = Date.now
  } = {}) {
    if (typeof fetchImpl !== 'function') throw new TypeError('A fetch implementation is required.');
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new RangeError('timeoutMs must be a positive integer.');
    if (!Number.isInteger(maxRetries) || maxRetries < 0) throw new RangeError('maxRetries must be a non-negative integer.');
    if (!Number.isInteger(rpmLimit) || rpmLimit <= 0 || !Number.isInteger(rpdLimit) || rpdLimit <= 0) {
      throw new RangeError('RPM and RPD limits must be positive integers.');
    }
    if (!Number.isInteger(concurrency) || concurrency <= 0 || !Number.isInteger(queueLimit) || queueLimit < 0) {
      throw new RangeError('Concurrency and queue limits are invalid.');
    }
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.maxRetries = Math.min(2, Math.max(0, maxRetries));
    this.rpmLimit = rpmLimit;
    this.rpdLimit = rpdLimit;
    this.sleep = sleep;
    this.random = random;
    this.now = now;
    this.cache = new Map();
    this.inFlight = new Map();
    this.circuit = { openUntil: 0, code: '' };
    this.calls = [];
    this.semaphore = new Semaphore(concurrency, queueLimit);
  }

  async generate({
    apiKey,
    model,
    systemInstruction,
    prompt,
    responseSchema,
    thinkingLevel = 'medium',
    maxOutputTokens = 8192,
    timeoutMs = this.timeoutMs,
    cacheIdentity = '',
    parseResponse = JSON.parse
  }) {
    if (!apiKey) throw providerError(0, 'missing_api_key');
    const requestBody = {
      model,
      system_instruction: systemInstruction,
      input: prompt,
      generation_config: {
        thinking_level: ['low', 'medium', 'high', 'xhigh'].includes(thinkingLevel) ? thinkingLevel : 'medium',
        max_output_tokens: maxOutputTokens
      },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: responseSchema
      },
      store: false
    };
    const credentialFingerprint = sha256(apiKey);
    const cacheKey = sha256(JSON.stringify({ requestBody, credentialFingerprint, cacheIdentity }));
    const cached = this.getCached(cacheKey);
    if (cached !== undefined) return structuredClone(cached);
    const pending = this.inFlight.get(cacheKey);
    if (pending) return structuredClone(await pending);

    const generation = this.generateUncached({
      apiKey,
      requestBody,
      cacheKey,
      parseResponse,
      timeoutMs
    });
    this.inFlight.set(cacheKey, generation);
    try {
      return structuredClone(await generation);
    } finally {
      this.inFlight.delete(cacheKey);
    }
  }

  async generateUncached({ apiKey, requestBody, cacheKey, parseResponse, timeoutMs }) {
    if (this.circuit.openUntil > this.now()) {
      throw providerError(0, `circuit_open_${this.circuit.code.toLowerCase()}`);
    }
    this.circuit = { openUntil: 0, code: '' };
    const deadline = this.now() + timeoutMs;
    let retryCount = 0;
    let compatibilityCount = 0;

    while (retryCount <= this.maxRetries) {
      const remainingMs = deadline - this.now();
      if (remainingMs <= 0) throw providerError(0, 'timeout');
      const attemptsLeft = this.maxRetries - retryCount + 1;
      const attemptTimeoutMs = Math.max(1, Math.floor(remainingMs / attemptsLeft));
      let response;
      let responseBody;
      try {
        const release = await this.semaphore.acquire(remainingMs);
        try {
          this.recordCall();
          response = await this.fetchImpl(endpoint, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-goog-api-key': apiKey
            },
            body: JSON.stringify(requestBody),
            signal: AbortSignal.timeout(attemptTimeoutMs)
          });
          try {
            responseBody = await response.json();
          } catch (error) {
            if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw error;
            responseBody = null;
          }
        } finally {
          release();
        }
      } catch (error) {
        if (['rpm_limit', 'rpd_limit', 'concurrency_limit'].includes(error?.providerCode)) throw error;
        const timedOut = error?.providerCode === 'timeout'
          || error?.name === 'TimeoutError'
          || error?.name === 'AbortError';
        if (!timedOut) throw providerError(0, 'network_error');
        if (retryCount >= this.maxRetries) throw providerError(0, 'timeout');
        await this.waitBeforeRetry(deadline, retryCount, 0);
        retryCount += 1;
        continue;
      }

      if (!response.ok) {
        const details = providerDetails(responseBody);
        if (response.status === 402 || response.status === 403) {
          this.openCircuit(details.code);
          throw providerError(response.status, details.code, details.message);
        }
        const dailyQuota = response.status === 429 && isDailyQuota(details.message);
        if (dailyQuota) {
          this.openCircuit('DAILY_QUOTA');
          throw providerError(response.status, 'daily_quota', details.message);
        }
        if (response.status === 400 && compatibilityCount < 5) {
          const adapted = adaptOptionalRequest(requestBody, details.message);
          if (adapted) {
            requestBody = adapted;
            compatibilityCount += 1;
            continue;
          }
        }

        const retryable = response.status === 408
          || response.status >= 500 && response.status <= 599
          || response.status === 429 && isMinuteQuota(details.message);
        if (!retryable || retryCount >= this.maxRetries) {
          throw providerError(response.status, details.code, details.message);
        }
        await this.waitBeforeRetry(deadline, retryCount, retryAfterMs(response, this.now()));
        retryCount += 1;
        continue;
      }

      if (responseBody?.status !== 'completed') throw providerError(0, 'incomplete_response');
      let parsed;
      try {
        parsed = parseResponse(outputText(responseBody));
      } catch (error) {
        if (error?.providerCode) throw error;
        throw providerError(0, 'invalid_response');
      }
      this.setCached(cacheKey, parsed);
      return structuredClone(parsed);
    }

    throw providerError(0, 'request_failed');
  }

  async waitBeforeRetry(deadline, retryCount, serverDelayMs) {
    const backoffMs = 250 * (2 ** retryCount);
    const jitterMs = Math.floor(this.random() * 250);
    const delayMs = Math.max(backoffMs, serverDelayMs) + jitterMs;
    if (delayMs >= deadline - this.now()) throw providerError(0, 'timeout');
    await this.sleep(delayMs);
  }

  recordCall() {
    const now = this.now();
    this.calls = this.calls.filter(time => now - time < rpdWindowMs);
    if (this.calls.filter(time => now - time < rpmWindowMs).length >= this.rpmLimit) {
      throw providerError(0, 'rpm_limit');
    }
    if (this.calls.length >= this.rpdLimit) throw providerError(0, 'rpd_limit');
    this.calls.push(now);
  }

  openCircuit(code) {
    this.circuit = { openUntil: this.now() + circuitCooldownMs, code };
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
    if (this.cache.size >= cacheMaxEntries) this.cache.delete(this.cache.keys().next().value);
    this.cache.set(key, { value: structuredClone(value), expiresAt: this.now() + cacheLifetimeMs });
  }
}

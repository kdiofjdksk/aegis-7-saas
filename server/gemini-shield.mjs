import { createHash } from 'node:crypto';

const paidPlans = new Set(['starter', 'pro', 'agency', 'agence']);
const cooldownMs = 15_000;

function isPaidUser(user) {
  return user
    && typeof user.id === 'string'
    && user.id.length > 0
    && paidPlans.has(String(user.plan || '').toLowerCase())
    && user.active !== false;
}

function hasValidLuhnChecksum(value) {
  let sum = 0;
  let doubleDigit = false;
  for (let index = value.length - 1; index >= 0; index -= 1) {
    let digit = Number(value[index]);
    if (doubleDigit) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    doubleDigit = !doubleDigit;
  }
  return sum % 10 === 0;
}

export function containsLuhnCardNumber(value) {
  if (typeof value === 'string') {
    for (const match of value.matchAll(/(?:^|[^\d])((?:\d[ -]?){12,18}\d)(?!\d)/g)) {
      const digits = match[1].replace(/\D/g, '');
      if (digits.length >= 13 && digits.length <= 19 && hasValidLuhnChecksum(digits)) return true;
    }
    return false;
  }
  if (Array.isArray(value)) return value.some(containsLuhnCardNumber);
  if (value && typeof value === 'object') return Object.values(value).some(containsLuhnCardNumber);
  return false;
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function anonymizeCase(caseData) {
  const structuredFields = new Set([
    'network', 'amount', 'currency', 'deadline', 'orderDate', 'deliveryDate',
    'threeDSStatus', 'deliveryAddressMatch', 'deliveryProof', 'refundPolicyAccepted',
    'ce30Available', 'letterLanguage'
  ]);
  const replacements = new Map();
  let tokenCount = 0;
  const tokenFor = (value, kind = 'REF') => {
    if (!value) return value;
    const key = `${kind}:${value}`;
    if (!replacements.has(key)) {
      tokenCount += 1;
      replacements.set(key, { token: `[${kind}_${tokenCount}]`, value });
    }
    return replacements.get(key).token;
  };
  const replaceKnownReference = value => {
    let result = value;
    for (const field of ['orderId', 'trackingNumber']) {
      const reference = caseData[field];
      if (typeof reference === 'string' && reference.length >= 3 && result.includes(reference)) {
        result = result.split(reference).join(tokenFor(reference));
      }
    }
    return result;
  };
  const scrubFreeText = value => {
    let result = replaceKnownReference(value);
    result = result.replace(/\b(?:CVV2?|CVC2?|security code|code de sécurité|cryptogram(?:me)?)\s*[:#-]?\s*\d{3,4}\b/gi, match => {
      const prefix = match.match(/^(?:CVV2?|CVC2?|security code|code de sécurité|cryptogram(?:me)?)\s*[:#-]?\s*/i)?.[0] || 'Code : ';
      return `${prefix}[MASQUÉ]`;
    });
    result = result.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, value => tokenFor(value, 'PII'));
    result = result.replace(/(?<!\w)\+?\d[\d ()./-]{7,}\d(?!\w)/g, value => {
      const digits = value.replace(/\D/g, '');
      return digits.length >= 8 && digits.length <= 15 ? tokenFor(value.trim(), 'PII') : value;
    });
    result = result.replace(/\b\d{1,5}\s+(?:[\p{L}.'-]+\s+){0,5}(?:rue|street|st\.|avenue|ave\.|boulevard|blvd\.|road|rd\.|chemin|place)\b[^,\n;.]{0,80}/giu, value => tokenFor(value.trim(), 'PII'));
    result = result.replace(/\b(?:client(?:e)?|customer|contact|madame|monsieur|mme|m\.)\s*[:,-]?\s+([A-ZÀ-ÖØ-Þ][\p{L}'’-]+(?:\s+[A-ZÀ-ÖØ-Þ][\p{L}'’-]+){0,2})/giu, (match, name) => {
      const prefix = match.slice(0, match.indexOf(name));
      return `${prefix}${tokenFor(name, 'PII')}`;
    });
    return result;
  };
  const visit = (value, key = '') => {
    if (typeof value === 'string') {
      if (key === 'orderId' || key === 'trackingNumber') return tokenFor(value);
      if (structuredFields.has(key)) return replaceKnownReference(value);
      return scrubFreeText(value);
    }
    if (Array.isArray(value)) return value.map(item => visit(item));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([childKey, child]) => [childKey, visit(child, childKey)]));
    }
    return value;
  };
  const safeCase = visit(caseData);
  const tokenMap = new Map([...replacements.values()].map(({ token, value }) => [token, value]));
  const restore = value => {
    if (typeof value === 'string') {
      let result = value.replace(/\[(?:REF|PII)_\d+\]/g, token => tokenMap.get(token) ?? token);
      result = result.replace(/\b(?:CVV2?|CVC2?|security code|code de sécurité|cryptogram(?:me)?)\s*[:#-]?\s*\d{3,4}\b/gi, match => {
        const prefix = match.match(/^(?:CVV2?|CVC2?|security code|code de sécurité|cryptogram(?:me)?)\s*[:#-]?\s*/i)?.[0] || 'Code : ';
        return `${prefix}[MASQUÉ]`;
      });
      return result;
    }
    if (Array.isArray(value)) return value.map(restore);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, restore(child)]));
    return value;
  };
  return { safeCase, restore, cacheIdentity: sha256(JSON.stringify(caseData)) };
}

function deterministicFallback(fallback, reason) {
  return {
    ...fallback,
    engineUsed: 'deterministic_fallback',
    fallbackReason: reason
  };
}

export class GeminiShield {
  constructor({ runtime, apiKey = '', model = 'gemini-4-hydrogen', thinkingLevel = 'medium', maxOutputTokens = 8192, timeoutMs = 21_000, onFailure = () => {} } = {}) {
    if (!runtime || typeof runtime.generate !== 'function') throw new TypeError('A Gemini runtime is required.');
    if (typeof onFailure !== 'function') throw new TypeError('An onFailure callback must be a function.');
    this.runtime = runtime;
    this.apiKey = apiKey;
    this.model = model;
    this.thinkingLevel = ['low', 'medium', 'high', 'xhigh'].includes(thinkingLevel) ? thinkingLevel : 'medium';
    this.maxOutputTokens = Number.isInteger(maxOutputTokens) && maxOutputTokens > 0 ? maxOutputTokens : 8192;
    this.timeoutMs = Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 21_000;
    this.onFailure = onFailure;
    this.cooldowns = new Map();
  }

  async generate({ caseData, user = null, fallback, runGemini }) {
    if (containsLuhnCardNumber(caseData)) {
      throw Object.assign(new Error('Les numéros de carte ne peuvent pas être saisis. Supprimez cette donnée puis réessayez.'), { status: 400 });
    }
    const sanitized = anonymizeCase(caseData);
    const safeFallback = () => sanitized.restore(fallback(sanitized.safeCase));

    if (!isPaidUser(user)) return deterministicFallback(safeFallback(), 'plan_not_paid');
    if (!this.apiKey) return deterministicFallback(safeFallback(), 'missing_api_key');
    if (typeof runGemini !== 'function') throw new TypeError('A Gemini generation function is required.');

    const now = Date.now();
    const nextAllowedAt = this.cooldowns.get(user.id) || 0;
    if (now < nextAllowedAt) return deterministicFallback(safeFallback(), 'user_cooldown');
    this.cooldowns.set(user.id, now + cooldownMs);
    if (this.cooldowns.size > 10_000) {
      for (const [userId, until] of this.cooldowns) {
        if (until <= now) this.cooldowns.delete(userId);
      }
    }

    try {
      const dossier = await runGemini({
        caseData: sanitized.safeCase,
        apiKey: this.apiKey,
        model: this.model,
        thinkingLevel: this.thinkingLevel,
        maxOutputTokens: this.maxOutputTokens,
        timeoutMs: this.timeoutMs,
        cacheIdentity: sanitized.cacheIdentity
      });
      return sanitized.restore(dossier);
    } catch (error) {
      this.onFailure(error);
      return deterministicFallback(safeFallback(), typeof error?.providerCode === 'string' ? error.providerCode : 'provider_error');
    }
  }
}

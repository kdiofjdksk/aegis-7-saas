import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { GeminiRuntime } from './gemini-runtime.mjs';
import { containsLuhnCardNumber, GeminiShield } from './server/gemini-shield.mjs';
import { calculateEvidenceScore, getDisputeTactic } from './dispute-strategy.mjs';
import { generateDeterministicDossier } from './dossier-engine.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const environmentKeysAtLaunch = new Set(Object.keys(process.env));
const port = Number(process.env.PORT || 3000);
const renderHostname = process.env.RENDER_EXTERNAL_HOSTNAME?.trim();
const listenAddress = process.env.HOST || (renderHostname ? '0.0.0.0' : '127.0.0.1');
const defaultModel = 'gemini-4-hydrogen';
const getModel = () => process.env.GEMINI_MODEL || defaultModel;
const shortRateLimit = 8;
const shortRateWindowMs = 15 * 60_000;
const dailyRateLimit = 30;
const dailyRateWindowMs = 24 * 60 * 60_000;
const bodyLimitBytes = 32 * 1024;
const requestsByAddress = new Map();
let rateLimitMaintenanceCounter = 0;
const allowedHosts = new Set([
  `127.0.0.1:${port}`,
  `localhost:${port}`,
  ...(renderHostname ? [renderHostname] : []),
  ...(process.env.ALLOWED_HOSTS || '').split(',').map(host => host.trim()).filter(Boolean)
].map(host => host.toLowerCase()));

async function loadLocalEnvironment() {
  try {
    const envText = await readFile(join(root, '.env'), 'utf8');
    for (const line of envText.split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!match || environmentKeysAtLaunch.has(match[1])) continue;
      process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function sendJson(response, status, payload) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  response.end(JSON.stringify(payload));
}

function invalidRequest(message = 'Les données du litige sont invalides. Vérifiez les champs et réessayez.') {
  return Object.assign(new Error(message), { status: 400 });
}

function validateStringField(payload, key, maxLength, { required = false, values } = {}) {
  const value = payload[key];
  if (value === undefined && !required) return '';
  if (typeof value !== 'string' || value.length > maxLength) throw invalidRequest();
  const trimmed = value.trim();
  if (required && !trimmed) throw invalidRequest();
  if (values && !values.includes(trimmed)) throw invalidRequest();
  return trimmed;
}

function validateDateField(payload, key, required = false) {
  const value = validateStringField(payload, key, 10, { required });
  if (!value) return '';
  const parsedDate = new Date(`${value}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== value) {
    throw invalidRequest('Une date est invalide. Utilisez le format jj/mm/aaaa.');
  }
  return value;
}

async function readJsonBody(request) {
  if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
    throw invalidRequest('Le format de la requête est invalide.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > bodyLimitBytes) {
      throw Object.assign(new Error('La requête est trop volumineuse.'), { status: 413 });
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw invalidRequest('Le format de la requête est invalide.');
  }
}

function normalizeCase(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw invalidRequest();
  }
  if (containsLuhnCardNumber(payload)) {
    throw invalidRequest('Les numéros de carte ne peuvent pas être saisis. Supprimez cette donnée puis réessayez.');
  }
  const allowedFields = new Set([
    'orderId', 'network', 'reason', 'amount', 'currency', 'deadline', 'orderDate', 'deliveryDate',
    'carrier', 'trackingNumber', 'threeDSStatus', 'customerCommunications', 'evidence',
    'deliveryAddressMatch', 'deliveryProof', 'refundPolicyAccepted', 'country', 'ce30Available',
    'letterLanguage'
  ]);
  if (Object.keys(payload).some(key => !allowedFields.has(key))) throw invalidRequest();
  const orderId = validateStringField(payload, 'orderId', 100, { required: true });
  const network = validateStringField(payload, 'network', 20, {
    required: true,
    values: ['Visa', 'Mastercard', 'Amex']
  });
  const reason = validateStringField(payload, 'reason', 120, { required: true });
  if (typeof payload.amount !== 'number' || !Number.isFinite(payload.amount) || payload.amount <= 0 || payload.amount > 10_000_000) {
    throw invalidRequest('Le montant est invalide.');
  }
  const currency = validateStringField(payload, 'currency', 3) || 'EUR';
  if (!/^[A-Z]{3}$/.test(currency)) throw invalidRequest();
  const evidenceInput = payload.evidence === undefined ? [] : payload.evidence;
  if (!Array.isArray(evidenceInput) || evidenceInput.length > 30) throw invalidRequest();
  const evidence = evidenceInput.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw invalidRequest();
    const keys = Object.keys(item);
    if (keys.some(key => !['label', 'present', 'value'].includes(key))) throw invalidRequest();
    if (typeof item.present !== 'boolean') throw invalidRequest();
    return {
      label: validateStringField(item, 'label', 160, { required: true }),
      present: item.present,
      value: validateStringField(item, 'value', 600)
    };
  });
  if (payload.ce30Available !== undefined && typeof payload.ce30Available !== 'boolean') throw invalidRequest();

  return {
    orderId,
    network,
    reason,
    tacticalPriority: getDisputeTactic(reason),
    amount: payload.amount,
    currency,
    deadline: validateDateField(payload, 'deadline', true),
    orderDate: validateDateField(payload, 'orderDate', true),
    deliveryDate: validateDateField(payload, 'deliveryDate'),
    carrier: validateStringField(payload, 'carrier', 120),
    trackingNumber: validateStringField(payload, 'trackingNumber', 160),
    threeDSStatus: validateStringField(payload, 'threeDSStatus', 20, {
      values: ['unknown', 'authenticated', 'attempted', 'failed', 'not_used']
    }) || 'unknown',
    customerCommunications: validateStringField(payload, 'customerCommunications', 4000),
    evidence,
    deliveryAddressMatch: validateStringField(payload, 'deliveryAddressMatch', 12, { values: ['unknown', 'yes', 'no'] }) || 'unknown',
    deliveryProof: validateStringField(payload, 'deliveryProof', 24, {
      values: ['unknown', 'signed', 'tracking_delivered', 'pickup_id', 'digital_log', 'none']
    }) || 'unknown',
    refundPolicyAccepted: validateStringField(payload, 'refundPolicyAccepted', 12, { values: ['unknown', 'yes', 'no'] }) || 'unknown',
    country: validateStringField(payload, 'country', 80),
    ce30Available: payload.ce30Available === true,
    letterLanguage: validateStringField(payload, 'letterLanguage', 2, { values: ['fr', 'en'] }) || 'fr'
  };
}

function buildUserPrompt(caseData) {
  const letterLanguageInstructions = caseData.letterLanguage === 'en'
    ? 'Write every part of the representation letter (subject, recipient, sections I-V) in English only. Translate relevant facts from French inputs; preserve proper nouns, order identifiers and exact reason codes. Do not copy French descriptive phrases into the letter. Keep the rest of the report in French.'
    : 'Rédige toute la lettre de contestation (objet, destinataire, sections I-V) uniquement en français. Traduis en français les faits pertinents provenant de champs en anglais; conserve les noms propres, numéros de commande et codes motif exacts. Le reste du rapport est en français.';
  return `Analyse le dossier ci-dessous. Les éléments sont des déclarations non vérifiées. Retourne uniquement un objet JSON conforme au schéma demandé, sans Markdown.\n\nDOSSIER FOURNI :\n${JSON.stringify(caseData, null, 2)}\n\nRègles : n’invente aucun fait, aucune preuve, date, authentification, politique acceptée, livraison, règle réseau, taux de gain ou ROI. Les données manquantes essentielles sont indiquées exactement par [DONNÉE MANQUANTE - À COMPLÉTER]. Les statuts d’éléments reflètent uniquement les champs et pièces déclarés, jamais une authentification indépendante. ${letterLanguageInstructions}\n\nLe diagnostic doit reprendre réseau et motif saisis et expliquer ce qui reste à confirmer. Verdict parmi SOLIDE, À RENFORCER, CRITIQUE. Décris une stratégie en 1 à 2 phrases sans garantie de résultat. L’audit doit inclure les éléments pertinents, une objection probable de l’émetteur et un contre-argument strictement factuel. La chronologie contient uniquement des dates et événements présents. La lettre est autonome, organisée en cinq sections I à V; n’ajoute pas de commentaire de modèle ou d’équipe. La checklist distingue pièces déclarées disponibles et pièces à collecter. La synthèse financière ne prédit jamais l’issue : indique que la décision dépend de la banque émettrice.`;
}

const aegisSystemInstruction = `Tu es AEGIS-7, un outil de préparation documentaire pour les litiges de paiement e-commerce. Tu structures les informations fournies sans prétendre être un avocat, un réseau de cartes ou un décideur bancaire. Tu n’as pas accès aux pièces originales ni aux portails des prestataires. Aucun résultat n’est garanti. N’expose pas de raisonnement privé.

Règles de structure : respecte les six sections demandées par l'utilisateur. La lettre de contestation (objet, destinataire, sections I-V) est rédigée dans la langue choisie, directement au nom du marchand, à la première personne du pluriel (we/nous selon la langue), comme une lettre autonome adressée au prestataire ou à l’émetteur et prête à être copiée-collée. Elle ne contient aucun commentaire sur l’origine des données, l’équipe, le modèle, la génération ou le degré de vérification. N’emploie pas dans cette lettre de formulations méta telles que « selon les informations fournies », « l’équipe indique », « à confirmer », « donnée signalée » ou « brouillon généré ».

Dans la section 4, affirme uniquement les faits présents dans le dossier. N’invente jamais une preuve, une date, une authentification, une communication, une livraison, une signature, une politique acceptée ou une règle de réseau. Si un fait nécessaire à une phrase de la lettre manque réellement, insère à cet endroit le marqueur exact [DONNÉE MANQUANTE - À COMPLÉTER]. N’utilise aucun autre crochet, champ fictif, avertissement ou méta-commentaire dans la lettre. Les preuves absentes doivent être omises de la lettre et listées dans l’audit ou la checklist, sauf si leur absence est elle-même un fait nécessaire à expliquer. N’ajoute pas de réserve juridique ni de prédiction dans la lettre. Garde le diagnostic, les limites, les incertitudes et les recommandations hors de la section 4.

Applique impérativement tacticalPriority du dossier comme règle de sélection des preuves, sans la recopier comme un fait. Pour les codes 10.4 et 4837, place l’authentification 3DS effectivement documentée et la cohérence des données de commande au premier plan. Pour le code 10.3, confirme le libellé et le contexte auprès du processeur; ne présume pas que le 3DS est applicable. Pour une marchandise non reçue (codes notamment 13.1, 4853 et C08), place en priorité le suivi et le statut daté du transporteur, la preuve de livraison, les notifications d’expédition et les échanges SAV avant litige. Ne présente jamais le 3DS comme une preuve de réception. Ne dis pas qu’aucun contact SAV n’a eu lieu sans élément explicite qui l’établit. Toute donnée absente reste signalée par le marqueur exact dans l’audit ou la checklist, et ne devient jamais une affirmation dans la lettre. Réponds uniquement au format JSON du schéma fourni. N’ajoute aucun balisage Markdown.`;

function isRateLimited(address) {
  const now = Date.now();
  const recent = (requestsByAddress.get(address) || []).filter(time => now - time < dailyRateWindowMs);
  if (recent.filter(time => now - time < shortRateWindowMs).length >= shortRateLimit || recent.length >= dailyRateLimit) {
    requestsByAddress.set(address, recent);
    return true;
  }
  recent.push(now);
  requestsByAddress.set(address, recent);
  rateLimitMaintenanceCounter += 1;
  if (requestsByAddress.size > 10_000 && rateLimitMaintenanceCounter % 500 === 0) {
    for (const [client, timestamps] of requestsByAddress) {
      const active = timestamps.filter(time => now - time < dailyRateWindowMs);
      if (active.length) requestsByAddress.set(client, active);
      else requestsByAddress.delete(client);
    }
    while (requestsByAddress.size > 10_000) {
      requestsByAddress.delete(requestsByAddress.keys().next().value);
    }
  }
  return false;
}

function getClientAddress(request) {
  const forwardedFor = request.headers['x-forwarded-for'];
  if (renderHostname && typeof forwardedFor === 'string') {
    const trustedClientAddress = forwardedFor.split(',').at(-1)?.trim();
    if (trustedClientAddress && isIP(trustedClientAddress)) return trustedClientAddress;
  }
  return request.socket.remoteAddress || 'local';
}

const structuredResponseSchema = {
  type: 'OBJECT',
  properties: {
    diagnostic: {
      type: 'OBJECT',
      properties: {
        network: { type: 'STRING' },
        reasonCode: { type: 'STRING' },
        explanation: { type: 'STRING' },
        verdict: { type: 'STRING', enum: ['SOLIDE', 'À RENFORCER', 'CRITIQUE'] },
        strategy: { type: 'STRING' }
      },
      required: ['network', 'reasonCode', 'explanation', 'verdict', 'strategy']
    },
    evidenceAudit: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          piece: { type: 'STRING' },
          status: { type: 'STRING', enum: ['FORTE', 'MOYENNE', 'MANQUANTE'] },
          issuerObjection: { type: 'STRING' },
          counterArgument: { type: 'STRING' }
        },
        required: ['piece', 'status', 'issuerObjection', 'counterArgument']
      }
    },
    timeline: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          date: { type: 'STRING' },
          event: { type: 'STRING' },
          evidence: { type: 'STRING' }
        },
        required: ['date', 'event', 'evidence']
      }
    },
    letter: {
      type: 'OBJECT',
      properties: {
        subject: { type: 'STRING' },
        recipient: { type: 'STRING' },
        sections: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: { title: { type: 'STRING' }, body: { type: 'STRING' } },
            required: ['title', 'body']
          }
        }
      },
      required: ['subject', 'recipient', 'sections']
    },
    checklist: {
      type: 'OBJECT',
      properties: {
        available: { type: 'ARRAY', items: { type: 'STRING' } },
        toCollect: { type: 'ARRAY', items: { type: 'STRING' } }
      },
      required: ['available', 'toCollect']
    },
    financial: {
      type: 'OBJECT',
      properties: {
        grossAmount: { type: 'NUMBER' },
        currency: { type: 'STRING' },
        summary: { type: 'STRING' }
      },
      required: ['grossAmount', 'currency', 'summary']
    }
  },
  required: ['diagnostic', 'evidenceAudit', 'timeline', 'letter', 'checklist', 'financial']
};

function interactionJsonSchema(schema) {
  if (Array.isArray(schema)) return schema.map(interactionJsonSchema);
  if (!schema || typeof schema !== 'object') return schema;
  return Object.fromEntries(Object.entries(schema).map(([key, value]) => [
    key,
    key === 'type' && typeof value === 'string'
      ? value.toLowerCase()
      : interactionJsonSchema(value)
  ]));
}

function normalizeStructuredDossier(value, caseData) {
  const fail = () => { throw Object.assign(new Error('Invalid structured response'), { code: 'invalid_structured_response' }); };
  const stringValue = (item, maxLength = 6000) => {
    if (typeof item !== 'string' || item.length > maxLength) fail();
    return item.trim();
  };
  const arrayValue = (item, maxLength = 30) => {
    if (!Array.isArray(item) || item.length > maxLength) fail();
    return item;
  };
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail();
  const { diagnostic, evidenceAudit, timeline, letter, checklist, financial } = value;
  if (!diagnostic || !letter || !checklist || !financial) fail();
  if (!['SOLIDE', 'À RENFORCER', 'CRITIQUE'].includes(diagnostic.verdict)) fail();
  stringValue(diagnostic.network, 100);
  stringValue(diagnostic.reasonCode, 120);
  if (typeof financial.grossAmount !== 'number' || typeof financial.currency !== 'string') fail();
  stringValue(financial.summary, 2000);
  if (!letter.sections || !Array.isArray(letter.sections) || letter.sections.length !== 5) fail();
  if (!checklist || !Array.isArray(checklist.available) || !Array.isArray(checklist.toCollect)) fail();
  return {
    diagnostic: {
      network: caseData.network,
      reasonCode: caseData.reason,
      explanation: stringValue(diagnostic.explanation),
      verdict: diagnostic.verdict,
      strategy: stringValue(diagnostic.strategy, 2000)
    },
    evidenceAudit: arrayValue(evidenceAudit).map(entry => {
      if (!entry || !['FORTE', 'MOYENNE', 'MANQUANTE'].includes(entry.status)) fail();
      return {
        piece: stringValue(entry.piece, 500),
        status: entry.status,
        issuerObjection: stringValue(entry.issuerObjection, 2000),
        counterArgument: stringValue(entry.counterArgument, 2000)
      };
    }),
    timeline: arrayValue(timeline).map(entry => ({
      date: stringValue(entry?.date, 80),
      event: stringValue(entry?.event, 1000),
      evidence: stringValue(entry?.evidence, 1000)
    })),
    letter: {
      subject: stringValue(letter.subject, 500),
      recipient: stringValue(letter.recipient, 500),
      sections: letter.sections.map(section => ({
        title: stringValue(section?.title, 200),
        body: stringValue(section?.body, 4000)
      }))
    },
    checklist: {
      available: arrayValue(checklist.available).map(item => stringValue(item, 500)),
      toCollect: arrayValue(checklist.toCollect).map(item => stringValue(item, 500))
    },
    financial: {
      grossAmount: caseData.amount,
      currency: caseData.currency,
      summary: 'Aucun taux de gain ni ROI n’est estimé à partir des données fournies. La décision appartient à la banque émettrice.'
    },
    evidenceScore: calculateEvidenceScore(caseData),
    engineUsed: 'gemini'
  };
}

await loadLocalEnvironment();

function positiveIntegerSetting(name, fallback, maximum) {
  const parsed = Number(process.env[name]);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= maximum ? parsed : fallback;
}

const geminiTimeoutMs = positiveIntegerSetting('GEMINI_TIMEOUT_MS', 21_000, 120_000);
const geminiMaxOutputTokens = positiveIntegerSetting('GEMINI_MAX_OUTPUT_TOKENS', 8192, 8192);
const geminiThinkingLevel = ['low', 'medium', 'high', 'xhigh'].includes(process.env.GEMINI_THINKING_LEVEL)
  ? process.env.GEMINI_THINKING_LEVEL
  : 'medium';
const geminiRuntime = new GeminiRuntime({ timeoutMs: geminiTimeoutMs });
const geminiShield = new GeminiShield({
  runtime: geminiRuntime,
  apiKey: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '',
  model: getModel(),
  thinkingLevel: geminiThinkingLevel,
  maxOutputTokens: geminiMaxOutputTokens,
  timeoutMs: geminiTimeoutMs,
  onFailure: error => console.error('Gemini generation failed; using the deterministic dossier engine.', {
    model: getModel(),
    status: Number.isInteger(error.providerStatus) ? error.providerStatus : 0,
    code: typeof error.providerCode === 'string' ? error.providerCode : 'request_failed'
  })
});

const demoCase = Object.freeze({
  orderId: 'DEMO-A7-001',
  network: 'Visa',
  reason: '13.1',
  amount: 249,
  currency: 'EUR',
  deadline: '2027-01-15',
  orderDate: '2026-12-10',
  deliveryDate: '2026-12-14',
  carrier: 'Colissimo',
  trackingNumber: 'DEMO-COL-001',
  threeDSStatus: 'unknown',
  customerCommunications: 'Exemple fictif : échange client à joindre avant toute soumission.',
  evidence: [
    { label: 'Confirmation de commande', present: true, value: 'Exemple fictif uniquement' },
    { label: 'Suivi Colissimo', present: true, value: 'Statut à vérifier sur la pièce originale' },
    { label: 'Échanges avant litige', present: false, value: 'À collecter' }
  ],
  deliveryAddressMatch: 'unknown',
  deliveryProof: 'tracking_delivered',
  refundPolicyAccepted: 'unknown',
  country: 'France',
  ce30Available: false,
  letterLanguage: 'fr'
});

async function generateDossier(caseData, user) {
  return geminiShield.generate({
    caseData,
    user,
    fallback: safeCase => generateDeterministicDossier(safeCase),
    runGemini: options => geminiRuntime.generate({
      ...options,
      systemInstruction: aegisSystemInstruction,
      prompt: buildUserPrompt(options.caseData),
      responseSchema: interactionJsonSchema(structuredResponseSchema),
      parseResponse: value => normalizeStructuredDossier(value, options.caseData)
    })
  });
}

const server = createServer(async (request, response) => {
  const host = request.headers.host?.toLowerCase();
  if (!host || !allowedHosts.has(host)) {
    sendJson(response, 403, { error: 'Hôte non autorisé.' });
    return;
  }

  const url = new URL(request.url, `http://${host}`);
  if (request.method === 'GET' && url.pathname === '/favicon.ico') {
    response.writeHead(204, { 'cache-control': 'public, max-age=86400' });
    response.end();
    return;
  }
  if (request.method === 'GET' && url.pathname === '/') {
    try {
      const html = await readFile(join(root, 'index.html'));
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer'
      });
      response.end(html);
    } catch {
      sendJson(response, 500, { error: 'Impossible de charger l’application.' });
    }
    return;
  }

  if (request.method === 'GET' && (url.pathname === '/health' || url.pathname === '/api/health')) {
    sendJson(response, 200, { status: 'ok' });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/demo/dossier') {
    sendJson(response, 200, {
      case: demoCase,
      dossier: generateDeterministicDossier(demoCase)
    });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/dispute-strategy.mjs') {
    try {
      const source = await readFile(join(root, 'dispute-strategy.mjs'));
      response.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff'
      });
      response.end(source);
    } catch (error) {
      console.error('Unable to load the strategy module.', error);
      sendJson(response, 500, { error: 'Impossible de charger cette ressource.' });
    }
    return;
  }

  if (request.method !== 'POST' || url.pathname !== '/api/generate') {
    sendJson(response, 404, { error: 'Route introuvable.' });
    return;
  }

  const origin = request.headers.origin;
  if (origin) {
    let originUrl;
    try {
      originUrl = new URL(origin);
    } catch {
      sendJson(response, 403, { error: 'Origine non autorisée.' });
      return;
    }
    if (!['http:', 'https:'].includes(originUrl.protocol) || originUrl.host.toLowerCase() !== host) {
      sendJson(response, 403, { error: 'Origine non autorisée.' });
      return;
    }
  }
  if (isRateLimited(getClientAddress(request))) {
    sendJson(response, 429, { error: 'Limite de générations atteinte. Réessayez plus tard.' });
    return;
  }

  try {
    const caseData = normalizeCase(await readJsonBody(request));
    const dossier = await generateDossier(caseData, request.authenticatedUser || null);
    sendJson(response, 200, { dossier });
  } catch (error) {
    if (error.status === 400 || error.status === 413) {
      sendJson(response, error.status, { error: error.message });
      return;
    }
    console.error('Dossier generation request failed.', {
      status: error.status || 500,
      type: typeof error.name === 'string' ? error.name : 'Error'
    });
    const status = error.status === 413 ? 413 : 500;
    const message = status === 413
      ? 'La requête est trop volumineuse.'
      : 'Impossible de préparer le dossier pour le moment. Vérifiez les informations et réessayez.';
    sendJson(response, status, { error: message });
  }
});

server.listen(port, listenAddress, () => {
  console.log(`AEGIS-7 server listening on ${listenAddress}:${port}`);
  console.log(`Gemini model: ${getModel()}`);
});

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isIP } from 'node:net';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import Stripe from 'stripe';
import { GeminiRuntime } from './gemini-runtime.mjs';
import { containsLuhnCardNumber, GeminiShield } from './server/gemini-shield.mjs';
import { AuthService } from './server/auth-service.mjs';
import { BillingService } from './server/billing-service.mjs';
import { Database } from './server/database.mjs';
import { createPasswordResetMailer } from './server/mailer.mjs';
import { plans, publicPlans } from './server/plans.config.mjs';
import { WorkspaceService } from './server/workspace-service.mjs';
import { calculateEvidenceScore, getDisputeTactic, getPriorityEvidence } from './dispute-strategy.mjs';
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
const authRequestsByAddress = new Map();
const anonymousDraftsByAddress = new Map();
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

async function readJsonBody(request, maxBytes = bodyLimitBytes) {
  if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
    throw invalidRequest('Le format de la requête est invalide.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) {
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

async function readRawBody(request, maxBytes = 1_000_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error('La requête est trop volumineuse.'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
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

function normalizeImportedCase(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || containsLuhnCardNumber(payload)) {
    throw invalidRequest('Un dossier contient des données invalides ou un numéro de carte.');
  }
  const allowedFields = new Set([
    'id', 'orderId', 'network', 'reasonCode', 'amount', 'currency', 'dueDate', 'orderDate',
    'deliveryDate', 'carrier', 'trackingNumber', 'threeDSStatus', 'customerCommunications',
    'deliveryAddressMatch', 'deliveryProof', 'refundPolicyAccepted', 'country', 'ce30Available',
    'letterLanguage', 'createdAt', 'isExample', 'evidence'
  ]);
  if (Object.keys(payload).some(key => !allowedFields.has(key))) throw invalidRequest('Un dossier contient un champ non autorisé.');
  const orderId = validateStringField(payload, 'orderId', 100, { required: true });
  const network = validateStringField(payload, 'network', 20, { required: true, values: ['Visa', 'Mastercard', 'Amex'] });
  const reasonCode = validateStringField(payload, 'reasonCode', 120, { required: true });
  if (typeof payload.amount !== 'number' || !Number.isFinite(payload.amount) || payload.amount <= 0 || payload.amount > 10_000_000) {
    throw invalidRequest('Le montant du dossier est invalide.');
  }
  const currency = validateStringField(payload, 'currency', 3) || 'EUR';
  if (!/^[A-Z]{3}$/.test(currency)) throw invalidRequest();
  const evidenceInput = payload.evidence === undefined ? [] : payload.evidence;
  if (!Array.isArray(evidenceInput) || evidenceInput.length > 30) throw invalidRequest();
  const evidence = evidenceInput.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some(key => !['label', 'present', 'value'].includes(key))) {
      throw invalidRequest();
    }
    if (typeof item.present !== 'boolean') throw invalidRequest();
    return {
      label: validateStringField(item, 'label', 160, { required: true }),
      present: item.present,
      value: validateStringField(item, 'value', 600)
    };
  });
  if (payload.ce30Available !== undefined && typeof payload.ce30Available !== 'boolean') throw invalidRequest();
  if (payload.isExample !== undefined && typeof payload.isExample !== 'boolean') throw invalidRequest();
  const createdAt = typeof payload.createdAt === 'string' && !Number.isNaN(Date.parse(payload.createdAt))
    ? new Date(payload.createdAt).toISOString()
    : new Date().toISOString();
  return {
    localId: typeof payload.id === 'string' ? payload.id.slice(0, 100) : '',
    orderId,
    network,
    reasonCode,
    amount: payload.amount,
    currency,
    dueDate: validateDateField({ date: payload.dueDate || '' }, 'date'),
    orderDate: validateDateField({ date: payload.orderDate || '' }, 'date'),
    deliveryDate: validateDateField({ date: payload.deliveryDate || '' }, 'date'),
    carrier: validateStringField(payload, 'carrier', 120),
    trackingNumber: validateStringField(payload, 'trackingNumber', 160),
    threeDSStatus: validateStringField(payload, 'threeDSStatus', 20, {
      values: ['unknown', 'authenticated', 'attempted', 'failed', 'not_used']
    }) || 'unknown',
    customerCommunications: validateStringField(payload, 'customerCommunications', 4000),
    deliveryAddressMatch: validateStringField(payload, 'deliveryAddressMatch', 12, { values: ['unknown', 'yes', 'no'] }) || 'unknown',
    deliveryProof: validateStringField(payload, 'deliveryProof', 24, {
      values: ['unknown', 'signed', 'tracking_delivered', 'pickup_id', 'digital_log', 'none']
    }) || 'unknown',
    refundPolicyAccepted: validateStringField(payload, 'refundPolicyAccepted', 12, { values: ['unknown', 'yes', 'no'] }) || 'unknown',
    country: validateStringField(payload, 'country', 80),
    ce30Available: payload.ce30Available === true,
    letterLanguage: validateStringField(payload, 'letterLanguage', 2, { values: ['fr', 'en'] }) || 'fr',
    createdAt,
    isExample: payload.isExample === true,
    evidence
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

function isAuthRateLimited(address) {
  const now = Date.now();
  const recent = (authRequestsByAddress.get(address) || []).filter(time => now - time < dailyRateWindowMs);
  if (recent.filter(time => now - time < shortRateWindowMs).length >= shortRateLimit || recent.length >= dailyRateLimit) {
    authRequestsByAddress.set(address, recent);
    return true;
  }
  recent.push(now);
  authRequestsByAddress.set(address, recent);
  if (authRequestsByAddress.size > 10_000) {
    for (const [client, timestamps] of authRequestsByAddress) {
      const active = timestamps.filter(time => now - time < dailyRateWindowMs);
      if (active.length) authRequestsByAddress.set(client, active);
      else authRequestsByAddress.delete(client);
    }
  }
  return false;
}

function isSameOrigin(request, host) {
  const origin = request.headers.origin;
  if (typeof origin !== 'string') return false;
  try {
    const parsed = new URL(origin);
    return ['http:', 'https:'].includes(parsed.protocol) && parsed.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

function requestAppUrl(request, host) {
  const configured = process.env.PUBLIC_APP_URL?.trim();
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error();
      if ((process.env.NODE_ENV === 'production' || renderHostname) && parsed.protocol !== 'https:') throw new Error();
      return parsed.origin;
    } catch {
      throw Object.assign(new Error('L’URL publique de l’application n’est pas configurée correctement.'), { status: 503 });
    }
  }
  const protocol = process.env.NODE_ENV === 'production' || renderHostname ? 'https:' : 'http:';
  return `${protocol}//${host}`;
}

function sendRouteError(response, error, genericMessage = 'Une erreur est survenue. Réessayez plus tard.') {
  const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
  if (status >= 500) {
    console.error('API request failed.', {
      status,
      type: typeof error?.name === 'string' ? error.name : 'Error'
    });
  }
  const safePublicMessage = typeof error?.publicMessage === 'string' ? error.publicMessage : '';
  sendJson(response, status, {
    error: status >= 500 ? (safePublicMessage || genericMessage) : error.message
  });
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

const database = await Database.open();
const passwordResetMailer = createPasswordResetMailer(process.env);
if (process.env.SMTP_URL && !passwordResetMailer) {
  console.error('Password reset email is disabled; SMTP_FROM is not configured.');
}
const authService = new AuthService({
  database,
  sendResetEmail: passwordResetMailer,
  secureCookies: process.env.NODE_ENV === 'production' || Boolean(renderHostname)
});
let stripeClient = null;
if (process.env.STRIPE_SECRET_KEY?.trim()) {
  try {
    stripeClient = new Stripe(process.env.STRIPE_SECRET_KEY.trim());
  } catch (error) {
    console.error('Stripe configuration could not be initialized.', { type: error?.name || 'Error' });
  }
}
const billingService = new BillingService({
  database,
  stripe: stripeClient,
  webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || ''
});
const workspaceService = new WorkspaceService({ database });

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

function requirePrincipal(principal) {
  if (!principal) throw Object.assign(new Error('Connectez-vous pour continuer.'), { status: 401 });
  return principal;
}

function freePreview(dossier, caseData) {
  const priority = getPriorityEvidence(caseData);
  const evidenceAudit = [...dossier.evidenceAudit];
  if (!priority.startsWith('Dossier bien renseigné :')
    && !evidenceAudit.some(entry => entry.piece === priority)) {
    evidenceAudit.push({
      piece: priority,
      status: 'MANQUANTE',
      issuerObjection: 'Cette pièce prioritaire n’est pas déclarée disponible dans le dossier.',
      counterArgument: 'Aucun contre-argument documentaire ne peut être formulé avant collecte de cette pièce.'
    });
  }
  return {
    diagnostic: dossier.diagnostic,
    evidenceAudit,
    checklist: {
      ...dossier.checklist,
      toCollect: evidenceAudit.filter(entry => entry.status === 'MANQUANTE').map(entry => entry.piece)
    },
    evidenceScore: dossier.evidenceScore,
    engineUsed: dossier.engineUsed,
    fallbackReason: dossier.fallbackReason,
    accessLevel: 'preview',
    plan: plans.free.id
  };
}

function sendHtml(response, html) {
  response.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer'
  });
  response.end(html);
}

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, character => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[character]);
}

const legalPages = {
  '/mentions-legales': {
    title: 'Mentions légales',
    body: '<h2>Édition du site</h2><p>Les informations d’identification de l’éditeur sont indiquées ci-dessus. Le directeur de publication et les coordonnées de l’hébergeur restent à renseigner par l’éditeur avant publication.</p>'
  },
  '/cgv': {
    title: 'Conditions générales de vente',
    body: `<h2>Service et commande</h2><p>AEGIS-7 fournit des outils d’aide à la structuration de dossiers de litige et à la préparation de brouillons. Les offres et tarifs en vigueur sont présentés sur la <a href="/pricing">page des offres</a>. Le service ne garantit ni l’acceptation d’un dossier ni l’issue d’un litige.</p><h2>Tarifs et offre de lancement</h2><ul>${['starter', 'pro', 'agence'].map(id => {
      const plan = plans[id];
      return plan.promoPriceLabel
        ? `<li><strong>${plan.name} :</strong> ${plan.promoPriceLabel} pendant ${plan.promoDurationMonths} mois, puis ${plan.priceLabel} sans engagement.</li>`
        : `<li><strong>${plan.name} :</strong> ${plan.priceLabel}.</li>`;
    }).join('')}</ul><h2>Informations à compléter</h2><p>Les modalités détaillées de souscription, de renouvellement, de résiliation, de rétractation et de règlement des litiges doivent être complétées et validées par l’éditeur avant commercialisation.</p>`
  },
  '/confidentialite': {
    title: 'Politique de confidentialité',
    body: '<h2>Données traitées</h2><p>Le service peut traiter les informations de compte, d’espace de travail, les dossiers saisis, les données de facturation et les journaux techniques nécessaires à son fonctionnement. N’y saisissez jamais de numéro de carte complet, de CVV ni de mot de passe.</p><h2>Demandes et informations complémentaires</h2><p>Pour toute demande concernant vos données, contactez l’adresse d’assistance indiquée ci-dessus. Les durées de conservation, bases légales, destinataires et modalités d’exercice des droits doivent être précisées par l’éditeur selon ses traitements réels avant publication.</p>'
  }
};

const server = createServer(async (request, response) => {
  const host = request.headers.host?.toLowerCase();
  if (!host || !allowedHosts.has(host)) {
    sendJson(response, 403, { error: 'Hôte non autorisé.' });
    return;
  }

  const url = new URL(request.url, `http://${host}`);
  const clientAddress = getClientAddress(request);

  if (request.method === 'GET' && url.pathname === '/favicon.ico') {
    response.writeHead(204, { 'cache-control': 'public, max-age=86400' });
    response.end();
    return;
  }
  if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/app')) {
    try {
      sendHtml(response, await readFile(join(root, 'index.html')));
    } catch {
      sendJson(response, 500, { error: 'Impossible de charger l’application.' });
    }
    return;
  }
  if (request.method === 'GET' && Object.hasOwn(legalPages, url.pathname)) {
    try {
      const template = await readFile(join(root, 'legal.html'), 'utf8');
      const page = legalPages[url.pathname];
      const values = {
        PAGE_TITLE: escapeHtml(page.title),
        LEGAL_BODY: page.body,
        COMPANY_NAME: escapeHtml(process.env.COMPANY_NAME?.trim() || 'À renseigner'),
        COMPANY_SIRET: escapeHtml(process.env.COMPANY_SIRET?.trim() || 'À renseigner'),
        COMPANY_ADDRESS: escapeHtml(process.env.COMPANY_ADDRESS?.trim() || 'À renseigner'),
        SUPPORT_EMAIL: escapeHtml(process.env.SUPPORT_EMAIL?.trim() || 'À renseigner')
      };
      sendHtml(response, template.replace(/\{\{([A-Z_]+)\}\}/g, (_, key) => values[key] ?? ''));
    } catch {
      sendJson(response, 500, { error: 'Impossible de charger la page légale.' });
    }
    return;
  }
  if (request.method === 'GET' && ['/signup', '/login', '/forgot-password', '/reset-password', '/account', '/pricing'].includes(url.pathname)) {
    try {
      sendHtml(response, await readFile(join(root, 'account.html')));
    } catch {
      sendJson(response, 500, { error: 'Impossible de charger la page de compte.' });
    }
    return;
  }
  if (request.method === 'GET' && (url.pathname === '/health' || url.pathname === '/api/health')) {
    sendJson(response, 200, { status: 'ok' });
    return;
  }
  if (request.method === 'GET' && url.pathname === '/api/plans') {
    sendJson(response, 200, { plans: publicPlans() });
    return;
  }
  if (request.method === 'GET' && url.pathname === '/api/demo/dossier') {
    sendJson(response, 200, { case: demoCase, dossier: generateDeterministicDossier(demoCase) });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/webhooks/stripe') {
    if (!stripeClient || !process.env.STRIPE_WEBHOOK_SECRET) {
      sendJson(response, 503, { error: 'Le traitement des paiements n’est pas configuré.' });
      return;
    }
    try {
      const rawBody = await readRawBody(request);
      let event;
      try {
        event = stripeClient.webhooks.constructEvent(
          rawBody,
          request.headers['stripe-signature'],
          process.env.STRIPE_WEBHOOK_SECRET
        );
      } catch {
        sendJson(response, 400, { error: 'Signature Stripe invalide.' });
        return;
      }
      const result = await billingService.handleWebhook(event);
      sendJson(response, 200, { received: true, duplicate: result.duplicate });
    } catch (error) {
      sendRouteError(response, error, 'Impossible de traiter cet événement Stripe.');
    }
    return;
  }

  if (url.pathname.startsWith('/api/auth/')) {
    if (request.method === 'GET' && url.pathname === '/api/auth/me') {
      try {
        const principal = requirePrincipal(await authService.principalFromRequest(request));
        const [billing, workspaces] = await Promise.all([
          billingService.status(principal),
          workspaceService.list(principal)
        ]);
        sendJson(response, 200, {
          user: { id: principal.id, email: principal.email },
          testPlanAccess: billingService.canUseTestPlans(principal),
          currentWorkspace: { id: principal.workspaceId, billingWorkspaceId: principal.billingWorkspaceId, role: principal.role },
          billing,
          workspaces
        });
      } catch (error) {
        sendRouteError(response, error);
      }
      return;
    }
    if (request.method !== 'POST' || ![
      '/api/auth/signup',
      '/api/auth/login',
      '/api/auth/logout',
      '/api/auth/forgot-password',
      '/api/auth/reset-password'
    ].includes(url.pathname)) {
      sendJson(response, 404, { error: 'Route introuvable.' });
      return;
    }
    if (!isSameOrigin(request, host)) {
      sendJson(response, 403, { error: 'Origine non autorisée.' });
      return;
    }
    if (isAuthRateLimited(clientAddress)) {
      sendJson(response, 429, { error: 'Trop de tentatives. Réessayez plus tard.' });
      return;
    }
    try {
      if (url.pathname === '/api/auth/logout') {
        await authService.logout(request);
        response.setHeader('set-cookie', authService.sessionCookie('', { clear: true }));
        sendJson(response, 200, { loggedOut: true });
        return;
      }
      const body = await readJsonBody(request);
      if (url.pathname === '/api/auth/signup') {
        const result = await authService.signup(body);
        response.setHeader('set-cookie', authService.sessionCookie(result.token));
        sendJson(response, 201, { user: result.user, workspaceId: result.workspaceId });
      } else if (url.pathname === '/api/auth/login') {
        const result = await authService.login(body);
        response.setHeader('set-cookie', authService.sessionCookie(result.token));
        sendJson(response, 200, { user: result.user, workspaceId: result.workspaceId });
      } else if (url.pathname === '/api/auth/forgot-password') {
        if (!passwordResetMailer) {
          throw Object.assign(new Error('La récupération par e-mail sera disponible après la configuration SMTP.'), { status: 503 });
        }
        await authService.forgotPassword(body.email, requestAppUrl(request, host));
        sendJson(response, 200, { message: 'Si un compte correspond à cette adresse, un lien de réinitialisation a été envoyé.' });
      } else {
        await authService.resetPassword(body);
        response.setHeader('set-cookie', authService.sessionCookie('', { clear: true }));
        sendJson(response, 200, { reset: true });
      }
    } catch (error) {
      sendRouteError(response, error);
    }
    return;
  }

  if (url.pathname.startsWith('/api/billing/')) {
    try {
      const principal = requirePrincipal(await authService.principalFromRequest(request));
      if (request.method === 'GET' && url.pathname === '/api/billing/status') {
        sendJson(response, 200, await billingService.status(principal));
        return;
      }
      if (request.method === 'GET' && url.pathname === '/api/billing/verify-checkout') {
        sendJson(response, 200, await billingService.verifyCheckout(url.searchParams.get('session_id'), principal));
        return;
      }
      if (request.method !== 'POST' || !['/api/billing/checkout', '/api/billing/portal', '/api/billing/test-plan'].includes(url.pathname)) {
        sendJson(response, 404, { error: 'Route introuvable.' });
        return;
      }
      if (!isSameOrigin(request, host)) {
        sendJson(response, 403, { error: 'Origine non autorisée.' });
        return;
      }
      if (isAuthRateLimited(clientAddress)) {
        sendJson(response, 429, { error: 'Trop de tentatives. Réessayez plus tard.' });
        return;
      }
      if (url.pathname === '/api/billing/test-plan') {
        const body = await readJsonBody(request);
        sendJson(response, 200, await billingService.activateTestPlan(body.planId, principal, body.accessToken));
      } else if (url.pathname === '/api/billing/checkout') {
        const body = await readJsonBody(request);
        sendJson(response, 200, await billingService.checkout(body.planId, principal, requestAppUrl(request, host)));
      } else {
        sendJson(response, 200, await billingService.portal(principal, new URL('/account', requestAppUrl(request, host)).toString()));
      }
    } catch (error) {
      sendRouteError(response, error, 'La demande de facturation a échoué. Vérifiez la configuration Stripe.');
    }
    return;
  }

  if (url.pathname.startsWith('/api/workspaces')) {
    try {
      const principal = requirePrincipal(await authService.principalFromRequest(request));
      if (request.method === 'GET' && url.pathname === '/api/workspaces') {
        sendJson(response, 200, { workspaces: await workspaceService.list(principal) });
        return;
      }
      if (request.method !== 'POST' || !isSameOrigin(request, host)) {
        sendJson(response, request.method === 'POST' ? 403 : 404, { error: request.method === 'POST' ? 'Origine non autorisée.' : 'Route introuvable.' });
        return;
      }
      const selectMatch = url.pathname.match(/^\/api\/workspaces\/([^/]+)\/select$/);
      if (selectMatch) {
        await authService.selectWorkspace(request, decodeURIComponent(selectMatch[1]));
        sendJson(response, 200, { selected: true });
        return;
      }
      const memberMatch = url.pathname.match(/^\/api\/workspaces\/([^/]+)\/members$/);
      if (memberMatch) {
        const body = await readJsonBody(request);
        const result = await workspaceService.addMember(principal, decodeURIComponent(memberMatch[1]), body.email);
        sendJson(response, 201, result);
        return;
      }
      if (url.pathname === '/api/workspaces') {
        const body = await readJsonBody(request);
        sendJson(response, 201, { workspace: await workspaceService.create(principal, body.name) });
        return;
      }
      sendJson(response, 404, { error: 'Route introuvable.' });
    } catch (error) {
      sendRouteError(response, error);
    }
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/disputes/import') {
    try {
      if (!isSameOrigin(request, host)) throw Object.assign(new Error('Origine non autorisée.'), { status: 403 });
      const principal = requirePrincipal(await authService.principalFromRequest(request));
      const body = await readJsonBody(request, 512 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).some(key => key !== 'cases')
        || !Array.isArray(body.cases) || body.cases.length > 100) {
        throw invalidRequest('Le fichier d’import est invalide (100 dossiers maximum).');
      }
      const cases = body.cases.map(normalizeImportedCase);
      const imported = await database.transaction(async tx => {
        let count = 0;
        for (const item of cases) {
          const result = await tx.query(
            `INSERT INTO disputes (id, workspace_id, order_id, data_json, created_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (workspace_id, order_id) DO NOTHING
             RETURNING id`,
            [randomUUID(), principal.workspaceId, item.orderId, JSON.stringify(item), principal.id, new Date().toISOString()]
          );
          if (result.rows[0]) count += 1;
        }
        return count;
      });
      sendJson(response, 200, { imported, duplicates: cases.length - imported });
    } catch (error) {
      sendRouteError(response, error);
    }
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/disputes') {
    try {
      const principal = requirePrincipal(await authService.principalFromRequest(request));
      const result = await database.query(
        'SELECT id, data_json, created_at FROM disputes WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 500',
        [principal.workspaceId]
      );
      sendJson(response, 200, {
        disputes: result.rows.map(row => ({ id: row.id, createdAt: row.created_at, ...JSON.parse(row.data_json) }))
      });
    } catch (error) {
      sendRouteError(response, error);
    }
    return;
  }

  const disputeMatch = url.pathname.match(/^\/api\/disputes\/([^/]+)$/);
  if (request.method === 'GET' && disputeMatch) {
    try {
      const principal = requirePrincipal(await authService.principalFromRequest(request));
      const result = await database.query(
        'SELECT id, data_json, created_at FROM disputes WHERE id = ? AND workspace_id = ?',
        [decodeURIComponent(disputeMatch[1]), principal.workspaceId]
      );
      if (!result.rows[0]) {
        sendJson(response, 404, { error: 'Dossier introuvable.' });
        return;
      }
      sendJson(response, 200, { dispute: { id: result.rows[0].id, createdAt: result.rows[0].created_at, ...JSON.parse(result.rows[0].data_json) } });
    } catch (error) {
      sendRouteError(response, error);
    }
    return;
  }

  const dossierMatch = url.pathname.match(/^\/api\/dossiers\/([^/]+)$/);
  if (request.method === 'GET' && dossierMatch) {
    try {
      const principal = requirePrincipal(await authService.principalFromRequest(request));
      const result = await database.query(
        'SELECT id, data_json, created_at FROM generated_dossiers WHERE id = ? AND workspace_id = ?',
        [decodeURIComponent(dossierMatch[1]), principal.workspaceId]
      );
      if (!result.rows[0]) {
        sendJson(response, 404, { error: 'Dossier introuvable.' });
        return;
      }
      sendJson(response, 200, { id: result.rows[0].id, createdAt: result.rows[0].created_at, dossier: JSON.parse(result.rows[0].data_json) });
    } catch (error) {
      sendRouteError(response, error);
    }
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
      sendRouteError(response, error, 'Impossible de charger cette ressource.');
    }
    return;
  }

  if (request.method !== 'POST' || url.pathname !== '/api/generate') {
    sendJson(response, 404, { error: 'Route introuvable.' });
    return;
  }
  if (!isSameOrigin(request, host)) {
    sendJson(response, 403, { error: 'Origine non autorisée.' });
    return;
  }
  if (isRateLimited(clientAddress)) {
    sendJson(response, 429, { error: 'Limite de générations atteinte. Réessayez plus tard.' });
    return;
  }

  try {
    const principal = await authService.principalFromRequest(request);
    const caseData = normalizeCase(await readJsonBody(request));
    const currentPlan = principal?.plan || plans.free.id;
    if (currentPlan === plans.free.id) {
      if (principal) {
        const used = await billingService.consumeFreeDraft(principal);
        if (used === null) throw Object.assign(new Error('La limite de trois brouillons du plan Free est atteinte.'), { status: 429 });
      } else {
        const anonymousCount = anonymousDraftsByAddress.get(clientAddress) || 0;
        if (anonymousCount >= plans.free.draftsLifetime) {
          throw Object.assign(new Error('La limite de trois brouillons gratuits est atteinte. Créez un compte ou consultez les offres.'), { status: 429 });
        }
        anonymousDraftsByAddress.set(clientAddress, anonymousCount + 1);
      }
    } else {
      const quota = await billingService.consumePaidDossier(principal, currentPlan);
      if (!quota) throw Object.assign(new Error('Le quota mensuel de votre abonnement est atteint.'), { status: 429 });
    }

    const dossier = await generateDossier(caseData, principal);
    if (currentPlan === plans.free.id) {
      sendJson(response, 200, { dossier: freePreview(dossier, caseData) });
      return;
    }

    const linkedDispute = principal
      ? await database.query(
        'SELECT id FROM disputes WHERE workspace_id = ? AND order_id = ?',
        [principal.workspaceId, caseData.orderId]
      )
      : { rows: [] };
    const dossierId = randomUUID();
    const completeDossier = { ...dossier, accessLevel: 'full', plan: currentPlan };
    await database.query(
      `INSERT INTO generated_dossiers (id, workspace_id, dispute_id, data_json, engine_used, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        dossierId,
        principal.workspaceId,
        linkedDispute.rows[0]?.id || null,
        JSON.stringify(completeDossier),
        completeDossier.engineUsed,
        principal.id,
        new Date().toISOString()
      ]
    );
    sendJson(response, 200, { dossier: { ...completeDossier, dossierId } });
  } catch (error) {
    sendRouteError(response, error, 'Impossible de préparer le dossier pour le moment. Vérifiez les informations et réessayez.');
  }
});

server.on('close', () => {
  database.close().catch(error => console.error('Database shutdown failed.', { type: error?.name || 'Error' }));
});
server.listen(port, listenAddress, () => {
  console.log(`AEGIS-7 server listening on ${listenAddress}:${port}`);
  console.log(`Gemini model: ${getModel()}`);
  console.log(`Database driver: ${database.kind}`);
});

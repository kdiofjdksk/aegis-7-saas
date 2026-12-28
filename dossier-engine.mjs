import { calculateEvidenceScore, getDisputeTactic, getPriorityEvidence } from './dispute-strategy.mjs';

const missing = '[DONNÉE MANQUANTE - À COMPLÉTER]';
const formatAmount = (amount, currency) => new Intl.NumberFormat('fr-FR', {
  style: 'currency',
  currency,
  maximumFractionDigits: 2
}).format(amount);
const formatDate = value => {
  if (!value) return missing;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? missing : new Intl.DateTimeFormat('fr-FR').format(date);
};

function auditEntries(caseData) {
  const evidence = Array.isArray(caseData.evidence) ? caseData.evidence : [];
  return evidence.map(entry => ({
    piece: entry.label,
    status: entry.present ? 'MOYENNE' : 'MANQUANTE',
    issuerObjection: entry.present
      ? 'La pièce est déclarée disponible, mais son contenu et son authenticité restent à vérifier.'
      : 'Cette pièce n’est pas déclarée disponible dans le dossier.',
    counterArgument: entry.present
      ? `Pièce déclarée : ${entry.value || entry.label}. Vérifiez que le document original étaye ce fait.`
      : 'Aucun contre-argument documentaire ne peut être formulé avant collecte de cette pièce.'
  }));
}

function letterSections(caseData, available) {
  const isEnglish = caseData.letterLanguage === 'en';
  const amount = formatAmount(caseData.amount, caseData.currency);
  const orderDate = formatDate(caseData.orderDate);
  const deliveryDate = formatDate(caseData.deliveryDate);
  const deliveryText = caseData.deliveryProof && !['unknown', 'none'].includes(caseData.deliveryProof)
    ? caseData.deliveryProof
    : missing;
  const communication = caseData.customerCommunications || missing;
  const pieces = available.length ? available.map(item => `- ${item}`).join('\n') : missing;

  if (isEnglish) {
    return [
      {
        title: 'I. Dispute reference',
        body: `We submit this response regarding order ${caseData.orderId}, for ${amount}. The reported network is ${caseData.network} and the reason code supplied is ${caseData.reason}.`
      },
      {
        title: 'II. Transaction facts',
        body: `Order date: ${orderDate}.\nDelivery date: ${deliveryDate}.\nCarrier: ${caseData.carrier || missing}.\nTracking reference: ${caseData.trackingNumber || missing}.`
      },
      {
        title: 'III. Delivery and customer context',
        body: `Declared delivery evidence: ${deliveryText}.\nCustomer communications: ${communication}.`
      },
      {
        title: 'IV. Documents submitted',
        body: pieces
      },
      {
        title: 'V. Request',
        body: `We ask that the dispute be reviewed against the documents actually attached to this response. No fact or evidence beyond the information stated above is asserted.`
      }
    ];
  }

  return [
    {
      title: 'I. Référence du litige',
      body: `Nous répondons au sujet de la commande ${caseData.orderId}, pour un montant de ${amount}. Le réseau indiqué est ${caseData.network} et le code motif communiqué est ${caseData.reason}.`
    },
    {
      title: 'II. Éléments de la transaction',
      body: `Date de commande : ${orderDate}.\nDate de livraison : ${deliveryDate}.\nTransporteur : ${caseData.carrier || missing}.\nRéférence de suivi : ${caseData.trackingNumber || missing}.`
    },
    {
      title: 'III. Livraison et contexte client',
      body: `Preuve de livraison déclarée : ${deliveryText}.\nÉchanges client : ${communication}.`
    },
    {
      title: 'IV. Documents joints',
      body: pieces
    },
    {
      title: 'V. Demande',
      body: 'Nous demandons que le litige soit réexaminé au regard des seuls documents effectivement joints à cette réponse. Aucun fait ni élément de preuve autre que ceux indiqués ci-dessus n’est affirmé.'
    }
  ];
}

export function generateDeterministicDossier(caseData) {
  const score = calculateEvidenceScore(caseData);
  const evidence = auditEntries(caseData);
  const available = evidence.filter(entry => entry.status !== 'MANQUANTE').map(entry => entry.piece);
  const toCollect = evidence.filter(entry => entry.status === 'MANQUANTE').map(entry => entry.piece);
  const timeline = [
    caseData.orderDate && { date: formatDate(caseData.orderDate), event: 'Commande déclarée', evidence: caseData.orderId },
    caseData.deliveryDate && { date: formatDate(caseData.deliveryDate), event: 'Date de livraison déclarée', evidence: caseData.deliveryProof || 'Aucune preuve de livraison déclarée' },
    caseData.deadline && { date: formatDate(caseData.deadline), event: 'Échéance de réponse déclarée', evidence: 'Échéance saisie dans le dossier' }
  ].filter(Boolean);
  const isEnglish = caseData.letterLanguage === 'en';

  return {
    diagnostic: {
      network: caseData.network,
      reasonCode: caseData.reason,
      explanation: `Indice documentaire déterministe : ${score}/100. Il mesure uniquement la présence des éléments déclarés et ne prédit pas la décision de la banque émettrice.`,
      verdict: score >= 75 ? 'SOLIDE' : score >= 45 ? 'À RENFORCER' : 'CRITIQUE',
      strategy: `${getDisputeTactic(caseData.reason)} Priorité pratique : ${getPriorityEvidence(caseData)}`
    },
    evidenceAudit: evidence,
    timeline,
    letter: {
      subject: isEnglish
        ? `Dispute response — order ${caseData.orderId}`
        : `Réponse au litige — commande ${caseData.orderId}`,
      recipient: isEnglish ? 'To the reviewing payment provider' : 'À l’attention du prestataire chargé de l’examen',
      sections: letterSections(caseData, available)
    },
    checklist: { available, toCollect },
    financial: {
      grossAmount: caseData.amount,
      currency: caseData.currency,
      summary: 'Montant contesté brut. L’issue dépend de la banque émettrice; aucun taux de réussite ni montant récupérable n’est estimé.'
    },
    evidenceScore: score,
    engineUsed: 'deterministic'
  };
}

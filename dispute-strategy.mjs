const fraudCodes = new Set(['10.3', '10.4', '4837', '4863']);
const nonReceiptCodes = new Set(['13.1', '4853', 'C08']);

function reasonCode(reasonValue) {
  const reason = typeof reasonValue === 'string' ? reasonValue.trim().toUpperCase() : '';
  return reason.match(/(?:^|[^A-Z0-9])(10\.3|10\.4|13\.1|13\.3|13\.6|4837|4853|4855|4863|C08|C31|C32)(?=$|[^A-Z0-9])/)?.[1] || '';
}

function reasonCategory(network, reasonValue) {
  const code = reasonCode(reasonValue);
  if ((network === 'Visa' && code === '13.1') || (network === 'Mastercard' && code === '4853') || (network === 'Amex' && code === 'C08')) return 'non-receipt';
  if ((network === 'Visa' && code === '13.3') || (network === 'Mastercard' && code === '4855') || (network === 'Amex' && ['C31', 'C32'].includes(code))) return 'not-as-described';
  if ((network === 'Visa' && code === '10.4') || (network === 'Mastercard' && ['4837', '4863'].includes(code))) return 'fraud';
  if (network === 'Visa' && code === '13.6') return 'credit-not-processed';
  return 'generic';
}

function weightedScore(criteria) {
  return Math.round(criteria.reduce((total, [weight, present]) => total + (present ? weight : 0), 0));
}

export function calculateEvidenceScore(caseData) {
  const item = caseData && typeof caseData === 'object' ? caseData : {};
  const core = Boolean(item.orderId && item.network && item.reason && item.orderDate);
  const hasTracking = Boolean(item.carrier && item.trackingNumber);
  const hasCommunications = Boolean(item.customerCommunications);
  const hasDeliveryProof = Boolean(item.deliveryProof && !['unknown', 'none'].includes(item.deliveryProof));
  const addressMatchKnown = ['yes', 'no'].includes(item.deliveryAddressMatch);
  const policyKnown = ['yes', 'no'].includes(item.refundPolicyAccepted);

  switch (reasonCategory(item.network, item.reason || item.reasonCode)) {
    case 'non-receipt':
      return weightedScore([
        [10, core],
        [20, hasTracking],
        [10, Boolean(item.deliveryDate)],
        [30, hasDeliveryProof],
        [15, hasCommunications],
        [5, item.refundPolicyAccepted === 'yes'],
        [5, addressMatchKnown],
        [5, Boolean(item.country)]
      ]);
    case 'not-as-described':
      return weightedScore([
        [20, core],
        [30, hasCommunications],
        [15, hasDeliveryProof],
        [20, item.refundPolicyAccepted === 'yes'],
        [15, hasTracking]
      ]);
    case 'fraud': {
      const visaCe30 = item.network === 'Visa' && reasonCode(item.reason || item.reasonCode) === '10.4';
      return weightedScore([
        [visaCe30 ? 25 : 35, item.threeDSStatus === 'authenticated'],
        ...(visaCe30 ? [[10, item.ce30Available === true]] : []),
        [30, core],
        [10, item.deliveryAddressMatch === 'yes'],
        [15, hasCommunications],
        [10, policyKnown]
      ]);
    }
    case 'credit-not-processed':
      return weightedScore([
        [30, core],
        [35, hasCommunications],
        [20, item.refundPolicyAccepted === 'yes'],
        [15, hasTracking]
      ]);
    default:
      return weightedScore([
        [35, core],
        [30, hasCommunications],
        [10, hasTracking],
        [10, Boolean(item.deliveryDate)],
        [5, policyKnown],
        [5, addressMatchKnown],
        [5, Boolean(item.country)]
      ]);
  }
}

export function getPriorityEvidence(caseData) {
  const item = caseData && typeof caseData === 'object' ? caseData : {};
  const category = reasonCategory(item.network, item.reason || item.reasonCode);
  const hasTracking = Boolean(item.carrier && item.trackingNumber);
  const hasCommunications = Boolean(item.customerCommunications);
  const hasDeliveryProof = Boolean(item.deliveryProof && !['unknown', 'none'].includes(item.deliveryProof));
  const hasOrderDetails = Boolean(item.orderId && item.orderDate);
  const policyKnown = ['yes', 'no'].includes(item.refundPolicyAccepted);
  const addressMatchKnown = ['yes', 'no'].includes(item.deliveryAddressMatch);
  const checks = {
    'non-receipt': [
      [hasDeliveryProof, 'Ajoutez une preuve de livraison adaptée au motif.'],
      [hasTracking, 'Renseignez le transporteur et le numéro de suivi.'],
      [Boolean(item.deliveryDate), 'Renseignez la date de livraison.'],
      [hasCommunications, 'Ajoutez les échanges client pertinents.'],
      [item.refundPolicyAccepted === 'yes', 'Documentez l’acceptation des CGV ou de la politique applicable.'],
      [addressMatchKnown, 'Précisez si les adresses de livraison et de facturation correspondent.'],
      [Boolean(item.country), 'Précisez le pays de la transaction.']
    ],
    'not-as-described': [
      [hasCommunications, 'Ajoutez les échanges client et les éléments décrivant l’offre contestée.'],
      [item.refundPolicyAccepted === 'yes', 'Documentez l’acceptation des CGV ou de la politique applicable.'],
      [hasDeliveryProof, 'Ajoutez une preuve de livraison ou d’exécution du service.'],
      [hasTracking, 'Renseignez le transporteur et le numéro de suivi.'],
      [hasOrderDetails, 'Complétez la référence et la date de commande.']
    ],
    fraud: [
      [item.threeDSStatus === 'authenticated', 'Joignez la preuve du statut 3DS authentifié, s’il est applicable.'],
      ...(item.network === 'Visa' && reasonCode(item.reason || item.reasonCode) === '10.4'
        ? [[item.ce30Available === true, 'Rassemblez les deux commandes antérieures non contestées CE 3.0, si disponibles.']]
        : []),
      [hasOrderDetails, 'Complétez la référence et la date de commande.'],
      [item.deliveryAddressMatch === 'yes', 'Vérifiez la cohérence des adresses et joignez la pièce correspondante.'],
      [hasCommunications, 'Ajoutez les échanges client pertinents.'],
      [policyKnown, 'Précisez si les CGV ou la politique applicable ont été acceptées.']
    ],
    'credit-not-processed': [
      [hasCommunications, 'Joignez la demande de remboursement et les échanges datés.'],
      [item.refundPolicyAccepted === 'yes', 'Documentez l’acceptation de la politique de remboursement.'],
      [hasOrderDetails, 'Complétez la référence et la date de commande.'],
      [hasTracking, 'Renseignez le transporteur et le numéro de suivi, s’il est pertinent.']
    ],
    generic: [
      [hasOrderDetails, 'Complétez la référence et la date de commande.'],
      [hasCommunications, 'Ajoutez les échanges client pertinents.'],
      [hasTracking, 'Renseignez le transporteur et le numéro de suivi, s’ils sont pertinents.'],
      [Boolean(item.deliveryDate), 'Renseignez la date de livraison, si elle est pertinente.'],
      [policyKnown, 'Précisez si les CGV ou la politique applicable ont été acceptées.'],
      [addressMatchKnown, 'Précisez si les adresses de livraison et de facturation correspondent.'],
      [Boolean(item.country), 'Précisez le pays de la transaction.']
    ]
  }[category];

  return checks.find(([present]) => !present)?.[1]
    || 'Dossier bien renseigné : vérifiez vos pièces jointes avant soumission.';
}

export function getDisputeTactic(reasonValue) {
  const reason = typeof reasonValue === 'string' ? reasonValue.trim() : '';
  const codes = [...reason.toUpperCase().matchAll(/(?:^|[^A-Z0-9])(10\.3|10\.4|13\.1|13\.3|13\.6|4837|4853|4855|4863|C08|C31|C32)(?=$|[^A-Z0-9])/g)]
    .map(match => match[1]);
  const hasFraudCode = codes.some(code => fraudCodes.has(code));
  const hasNonReceiptCode = codes.some(code => nonReceiptCodes.has(code));
  const hasFraudLabel = /\b(?:fraud|fraude|unauthori[sz]ed|non[\s-]*autorisé(?:e|es|s)?)\b/i.test(reason);
  const hasNonReceiptLabel = /non[\s-]*re[çc]u(?:e|es|s)?|not\s+received|goods\s+(?:or\s+services\s+)?not\s+received/i.test(reason);
  const isFraud = hasFraudCode || hasFraudLabel;
  const isNonReceipt = hasNonReceiptCode || hasNonReceiptLabel;

  if (isFraud && isNonReceipt) {
    return 'Motif ambigu ou contradictoire : ne choisis pas de stratégie par défaut. Signale la contradiction dans le diagnostic et demande le code ou libellé exact. N’invente ni règle ni argumentaire dans la lettre.';
  }
  if (codes.includes('10.3')) {
    return 'FRAUDE — code 10.3 fourni : confirme le libellé exact auprès du processeur et n’assimile pas ce code à un motif de fraude à distance. Priorise les éléments de transaction et d’autorisation réellement disponibles et pertinents pour le contexte; ne présente le 3DS que s’il est documenté et applicable. N’invente aucune preuve AVS/CVV, appareil ou adresse.';
  }
  if (isFraud) {
    return 'FRAUDE / TRANSACTION NON AUTORISÉE : priorise le statut 3DS effectivement saisi et la cohérence interne des éléments de commande (numéro, date, montant et réseau). N’affirme une authentification réussie que si le statut fourni le dit explicitement. Le 3DS ne prouve pas à lui seul l’identité du titulaire et n’autorise aucune affirmation sur AVS/CVV, appareil ou adresse en l’absence de ces données.';
  }
  if (isNonReceipt) {
    return 'MARCHANDISE NON REÇUE : priorise la preuve de livraison du transporteur, le numéro de suivi, la date et le statut de livraison, les notifications d’expédition, puis les échanges SAV antérieurs au litige. Affirme une absence de contact SAV uniquement si elle est explicitement établie par les informations fournies. Si statut, notification ou chronologie des contacts manque, marque cette donnée manquante dans l’audit et la checklist et omets l’affirmation de la lettre. Le 3DS n’est pas une preuve de livraison et ne doit pas être présenté comme l’argument central.';
  }
  if (codes.some(code => ['13.3', '4855', 'C31', 'C32'].includes(code))) {
    return 'PRODUIT OU SERVICE CONTESTÉ : confirme le libellé et le contexte auprès du processeur. Priorise les éléments de commande, les échanges client et les pièces qui décrivent précisément l’offre et la politique applicable. Ne déduis pas que le produit était conforme à partir de la seule présence d’une commande.'; 
  }
  if (codes.includes('13.6')) {
    return 'CRÉDIT NON TRAITÉ : confirme le motif exact et les exigences auprès du processeur. Priorise la demande de remboursement, les échanges datés et les éléments de traitement ou de non-traitement effectivement disponibles; n’affirme pas qu’un crédit a été émis sans preuve.'; 
  }
  return 'MOTIF À QUALIFIER : utilise le code et son libellé fournis pour adapter l’analyse. S’ils sont absents ou ne correspondent pas aux catégories connues, ne déduis pas une catégorie ni une règle réseau; indique l’information exacte à confirmer dans l’audit. N’invente aucune priorité probatoire.';
}

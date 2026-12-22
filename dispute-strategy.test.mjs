import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateEvidenceScore, getDisputeTactic, getPriorityEvidence } from './dispute-strategy.mjs';

test('fraud reason codes prioritize documented 3DS and order consistency', () => {
  for (const reason of ['10.4 · Fraude', '4837 · Unauthorized']) {
    const tactic = getDisputeTactic(reason);
    assert.match(tactic, /FRAUDE/);
    assert.match(tactic, /3DS/);
    assert.match(tactic, /cohérence/);
    assert.doesNotMatch(tactic, /preuve de livraison/);
  }
});

test('Visa 10.3 asks to confirm the exact context instead of assuming 3DS relevance', () => {
  const tactic = getDisputeTactic('10.3 · Fraud');
  assert.match(tactic, /confirme le libellé exact/);
  assert.match(tactic, /ne présente le 3DS que s’il est documenté et applicable/);
});

test('non-receipt reason codes prioritize delivery and support records, not 3DS', () => {
  for (const reason of ['13.1 · Non reçu', '4853 · Non reçu', 'C08 · Goods not received']) {
    const tactic = getDisputeTactic(reason);
    assert.match(tactic, /MARCHANDISE NON REÇUE/);
    assert.match(tactic, /numéro de suivi/);
    assert.match(tactic, /notifications d’expédition/);
    assert.match(tactic, /SAV/);
    assert.match(tactic, /3DS n’est pas une preuve de livraison/);
  }
});

test('ambiguous and unknown reasons do not receive an invented strategy', () => {
  assert.match(getDisputeTactic('10.4 · Non reçu'), /ambigu ou contradictoire/);
  assert.match(getDisputeTactic('13.2 · Produit différent'), /MOTIF À QUALIFIER/);
});

test('known card-network reason groups receive bounded deterministic evidence indices', () => {
  const cases = [
    ['Visa', '13.1'],
    ['Visa', '13.3'],
    ['Visa', '10.4'],
    ['Visa', '13.6'],
    ['Mastercard', '4853'],
    ['Mastercard', '4837'],
    ['Mastercard', '4855'],
    ['Mastercard', '4863'],
    ['Amex', 'C08'],
    ['Amex', 'C31'],
    ['Amex', 'C32'],
    ['Amex', 'unknown']
  ];
  for (const [network, reason] of cases) {
    const score = calculateEvidenceScore({ network, reason, orderId: 'A-1', amount: 10, orderDate: '2026-01-01' });
    assert.ok(Number.isInteger(score) && score >= 0 && score <= 100, `${network} ${reason} score was ${score}`);
    assert.equal(score, calculateEvidenceScore({ network, reason, orderId: 'A-1', amount: 10, orderDate: '2026-01-01' }));
  }
});

test('Visa 10.4 CE 3.0 evidence and non-receipt delivery evidence improve the relevant index', () => {
  const fraudCase = { network: 'Visa', reason: '10.4', orderId: 'A-1', amount: 249, orderDate: '2026-01-01' };
  const fraudWithCe30 = { ...fraudCase, threeDSStatus: 'authenticated', ce30Available: true };
  assert.ok(calculateEvidenceScore(fraudWithCe30) > calculateEvidenceScore(fraudCase));

  const deliveryCase = { network: 'Visa', reason: '13.1', orderId: 'A-1', amount: 249, orderDate: '2026-01-01' };
  const deliveryWithEvidence = {
    ...deliveryCase,
    carrier: 'Colissimo',
    trackingNumber: 'DEMO-1',
    deliveryDate: '2026-01-10',
    deliveryProof: 'signed',
    customerCommunications: 'Échange avant litige'
  };
  assert.ok(calculateEvidenceScore(deliveryWithEvidence) > calculateEvidenceScore(deliveryCase));
});

test('Visa 10.3 does not receive a 3DS score bonus without confirmed applicability', () => {
  const base = { network: 'Visa', reason: '10.3', orderId: 'A-1', amount: 249, orderDate: '2026-01-01' };
  assert.equal(
    calculateEvidenceScore({ ...base, threeDSStatus: 'authenticated' }),
    calculateEvidenceScore(base)
  );
});

test('amount and derived evidence snapshots do not change the evidence score', () => {
  const base = {
    network: 'Visa',
    reason: '13.1',
    orderId: 'A-1',
    amount: 249,
    orderDate: '2026-01-01',
    deliveryDate: '2026-01-03',
    carrier: 'Colissimo',
    trackingNumber: 'TRACK-1',
    deliveryProof: 'tracking_delivered',
    customerCommunications: 'Échange client'
  };
  const score = calculateEvidenceScore(base);
  assert.equal(calculateEvidenceScore({ ...base, amount: 299 }), score);
  assert.equal(calculateEvidenceScore({
    ...base,
    evidence: [{ label: 'Date de livraison', present: true, value: '03/01/2026' }]
  }), score);
});

test('priority evidence is deterministic and specific to the reason category', () => {
  assert.equal(
    getPriorityEvidence({ network: 'Visa', reason: '13.1', orderId: 'A-1', orderDate: '2026-01-01' }),
    'Ajoutez une preuve de livraison adaptée au motif.'
  );
  assert.equal(
    getPriorityEvidence({ network: 'Visa', reason: '10.4', orderId: 'A-1', orderDate: '2026-01-01' }),
    'Joignez la preuve du statut 3DS authentifié, s’il est applicable.'
  );
  assert.equal(
    getPriorityEvidence({
      network: 'Visa',
      reason: '13.1',
      orderId: 'A-1',
      orderDate: '2026-01-01',
      deliveryDate: '2026-01-03',
      carrier: 'Colissimo',
      trackingNumber: 'TRACK-1',
      deliveryProof: 'signed',
      customerCommunications: 'Échange client',
      refundPolicyAccepted: 'yes',
      deliveryAddressMatch: 'yes',
      country: 'France'
    }),
    'Dossier bien renseigné : vérifiez vos pièces jointes avant soumission.'
  );
});

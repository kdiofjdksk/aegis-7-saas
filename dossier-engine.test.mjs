import assert from 'node:assert/strict';
import test from 'node:test';
import { generateDeterministicDossier } from './dossier-engine.mjs';

const baseCase = {
  orderId: 'DEMO-A7-001',
  network: 'Visa',
  reason: '13.1',
  amount: 249,
  currency: 'EUR',
  deadline: '2026-12-31',
  orderDate: '2026-12-01',
  deliveryDate: '',
  carrier: '',
  trackingNumber: '',
  threeDSStatus: 'unknown',
  customerCommunications: '',
  deliveryAddressMatch: 'unknown',
  deliveryProof: 'unknown',
  refundPolicyAccepted: 'unknown',
  country: '',
  ce30Available: false,
  letterLanguage: 'fr',
  evidence: [
    { label: 'Date de commande', present: true, value: '01/12/2026' },
    { label: 'Preuve de livraison', present: false, value: 'Non renseigné' }
  ]
};

test('deterministic dossier returns the expected sections without inventing missing facts', () => {
  const dossier = generateDeterministicDossier(baseCase);
  assert.equal(dossier.letter.sections.length, 5);
  assert.equal(dossier.evidenceScore, 10);
  assert.deepEqual(dossier.checklist.available, ['Date de commande']);
  assert.deepEqual(dossier.checklist.toCollect, ['Preuve de livraison']);
  assert.match(dossier.letter.sections[1].body, /\[DONNÉE MANQUANTE - À COMPLÉTER\]/);
  assert.match(dossier.letter.sections[4].body, /Aucun fait ni élément de preuve autre/);
  assert.doesNotMatch(JSON.stringify(dossier.timeline), /livré|reçu/i);
});

test('deterministic dossier supports an English letter while keeping the report factual', () => {
  const dossier = generateDeterministicDossier({ ...baseCase, letterLanguage: 'en' });
  assert.match(dossier.letter.subject, /^Dispute response/);
  assert.equal(dossier.letter.sections.length, 5);
  assert.match(dossier.letter.sections[0].body, /Visa/);
  assert.match(dossier.financial.summary, /banque émettrice/);
});

test('deterministic dossier handles a fully declared evidence list and timeline', () => {
  const dossier = generateDeterministicDossier({
    ...baseCase,
    deliveryDate: '2026-12-04',
    deliveryProof: 'signed',
    evidence: [{ label: 'Preuve de livraison', present: true, value: 'Signature déclarée' }]
  });
  assert.deepEqual(dossier.checklist.available, ['Preuve de livraison']);
  assert.deepEqual(dossier.checklist.toCollect, []);
  assert.equal(dossier.timeline.length, 3);
  assert.match(dossier.evidenceAudit[0].counterArgument, /Signature déclarée/);
});

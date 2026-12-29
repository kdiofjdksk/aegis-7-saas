export const plans = Object.freeze({
  free: Object.freeze({
    id: 'free',
    name: 'Free',
    monthlyPriceCents: 0,
    priceLabel: '0 €',
    includedPerMonth: null,
    draftsLifetime: 3,
    fullExportsPerMonth: 0,
    members: 1,
    multiWorkspace: false,
    whiteLabelPdf: false,
    gemini: false,
    priceIdEnvironmentKeys: Object.freeze([])
  }),
  starter: Object.freeze({
    id: 'starter',
    name: 'Starter',
    monthlyPriceCents: 2000,
    priceLabel: '20,00 €/mois',
    includedPerMonth: 5,
    effectiveUnitPrice: '4,00 €/dossier',
    draftsLifetime: null,
    fullExportsPerMonth: 5,
    members: 1,
    multiWorkspace: false,
    whiteLabelPdf: false,
    gemini: true,
    priceIdEnvironmentKeys: Object.freeze(['STRIPE_PRICE_STARTER_MONTHLY', 'STRIPE_PRICE_STARTER'])
  }),
  pro: Object.freeze({
    id: 'pro',
    name: 'Pro',
    monthlyPriceCents: 5999,
    priceLabel: '59,99 €/mois',
    includedPerMonth: 25,
    effectiveUnitPrice: '2,40 €/dossier',
    draftsLifetime: null,
    fullExportsPerMonth: 25,
    members: 1,
    multiWorkspace: false,
    whiteLabelPdf: false,
    gemini: true,
    recommended: true,
    priceIdEnvironmentKeys: Object.freeze(['STRIPE_PRICE_PRO_MONTHLY', 'STRIPE_PRICE_PRO'])
  }),
  agence: Object.freeze({
    id: 'agence',
    name: 'Agence',
    monthlyPriceCents: 21900,
    priceLabel: '219,00 €/mois',
    includedPerMonth: 150,
    effectiveUnitPrice: '1,46 €/dossier',
    draftsLifetime: null,
    fullExportsPerMonth: 150,
    members: 5,
    multiWorkspace: true,
    whiteLabelPdf: true,
    gemini: true,
    priceIdEnvironmentKeys: Object.freeze(['STRIPE_PRICE_AGENCY_MONTHLY', 'STRIPE_PRICE_AGENCY', 'STRIPE_PRICE_AGENCE'])
  })
});

export function getPlanPriceId(planId, environment = process.env) {
  const plan = plans[planId];
  if (!plan) return '';
  return plan.priceIdEnvironmentKeys.map(key => environment[key]?.trim()).find(Boolean) || '';
}

export function findPlanByPriceId(priceId, environment = process.env) {
  if (!priceId) return null;
  return Object.values(plans).find(plan => plan.id !== 'free'
    && plan.priceIdEnvironmentKeys.some(key => environment[key]?.trim() === priceId)) || null;
}

export function publicPlans() {
  return Object.values(plans).map(({ priceIdEnvironmentKeys, ...plan }) => plan);
}

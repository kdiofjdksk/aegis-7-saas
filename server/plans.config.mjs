export const plans = Object.freeze({
  free: Object.freeze({
    id: 'free',
    name: 'Gratuit',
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
    monthlyPriceCents: 2199,
    priceLabel: '21,99 €/mois',
    promoMonthlyPriceCents: 100,
    promoPriceLabel: '1 €/mois',
    promoDurationMonths: 3,
    promoDiscountCents: 2099,
    couponEnvironmentKey: 'STRIPE_COUPON_STARTER_3M',
    includedPerMonth: 5,
    effectiveUnitPrice: '4,40 €/dossier',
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
    promoMonthlyPriceCents: 4999,
    promoPriceLabel: '49,99 €/mois',
    promoDurationMonths: 3,
    promoDiscountCents: 1000,
    couponEnvironmentKeys: Object.freeze(['STRIPE_COUPON_PRO', 'STRIPE_COUPON_PRO_3M']),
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
    monthlyPriceCents: 18900,
    priceLabel: '189,00 €/mois',
    promoMonthlyPriceCents: 12700,
    promoPriceLabel: '127,00 €/mois',
    promoDurationMonths: 3,
    promoDiscountCents: 6200,
    couponEnvironmentKeys: Object.freeze(['STRIPE_COUPON_SCALE', 'STRIPE_COUPON_AGENCY_3M']),
    includedPerMonth: 150,
    effectiveUnitPrice: '1,26 €/dossier',
    draftsLifetime: null,
    fullExportsPerMonth: 150,
    members: 5,
    multiWorkspace: true,
    whiteLabelPdf: true,
    gemini: true,
    priceIdEnvironmentKeys: Object.freeze(['STRIPE_PRICE_AGENCY_MONTHLY', 'STRIPE_PRICE_SCALE', 'STRIPE_PRICE_AGENCY', 'STRIPE_PRICE_AGENCE'])
  })
});

export function getPlanPriceId(planId, environment = process.env) {
  const plan = plans[planId];
  if (!plan) return '';
  return plan.priceIdEnvironmentKeys.map(key => environment[key]?.trim()).find(Boolean) || '';
}

export function getPlanCouponId(planId, environment = process.env) {
  return plans[planId]?.couponEnvironmentKeys
    .map(key => environment[key]?.trim())
    .find(Boolean) || '';
}

export function findPlanByPriceId(priceId, environment = process.env) {
  if (!priceId) return null;
  return Object.values(plans).find(plan => plan.id !== 'free'
    && plan.priceIdEnvironmentKeys.some(key => environment[key]?.trim() === priceId)) || null;
}

export function publicPlans() {
  return Object.values(plans).map(({ priceIdEnvironmentKeys, couponEnvironmentKeys, ...plan }) => plan);
}

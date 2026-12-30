import assert from 'node:assert/strict';
import test from 'node:test';
import { AuthService } from './auth-service.mjs';
import { BillingService } from './billing-service.mjs';
import { Database } from './database.mjs';
import { getPlanCouponId, getPlanPriceId, plans, publicPlans } from './plans.config.mjs';

async function setup(t, environment = {}) {
  const database = await Database.open({ sqlitePath: ':memory:', nodeEnv: 'test' });
  t.after(() => database.close());
  const auth = new AuthService({ database });
  const account = await auth.signup({
    email: 'billing@example.test',
    password: 'Strong-Aegis-Password-2030!'
  });
  const principal = await auth.principalFromRequest({
    headers: { cookie: `aegis7_session=${account.token}` }
  });
  return {
    database,
    auth,
    account,
    principal,
    billing: new BillingService({ database, environment })
  };
}

test('Price ID resolution follows the monthly-to-legacy fallback contract', () => {
  assert.equal(getPlanPriceId('starter', {
    STRIPE_PRICE_STARTER_MONTHLY: '',
    STRIPE_PRICE_STARTER: 'price_starter_legacy'
  }), 'price_starter_legacy');
  assert.equal(getPlanPriceId('pro', {
    STRIPE_PRICE_PRO_MONTHLY: 'price_pro_monthly',
    STRIPE_PRICE_PRO: 'price_pro_legacy'
  }), 'price_pro_monthly');
  assert.equal(getPlanPriceId('agence', {
    STRIPE_PRICE_AGENCY_MONTHLY: '',
    STRIPE_PRICE_SCALE: 'price_scale',
    STRIPE_PRICE_AGENCY: '',
    STRIPE_PRICE_AGENCE: 'price_agence_legacy'
  }), 'price_scale');
  assert.equal(getPlanPriceId('pro', { STRIPE_PRICE_PRO: 'price_pro_legacy' }), 'price_pro_legacy');
});

test('launch pricing exposes regular and three-month prices from the server plan catalog', () => {
  assert.equal(plans.starter.monthlyPriceCents, 2199);
  assert.equal(plans.starter.priceLabel, '21,99 €/mois');
  assert.equal(plans.starter.promoPriceLabel, undefined);
  assert.equal(getPlanCouponId('starter', { STRIPE_COUPON_STARTER_3M: 'must_not_apply' }), '');
  assert.deepEqual(
    ['pro', 'agence'].map(id => [
      plans[id].monthlyPriceCents,
      plans[id].promoMonthlyPriceCents,
      plans[id].promoDurationMonths,
      plans[id].promoDiscountCents
    ]),
    [[5999, 4999, 3, 1000], [18900, 12700, 3, 6200]]
  );
  assert.equal(getPlanCouponId('pro', { STRIPE_COUPON_PRO_3M: ' coupon_pro ' }), 'coupon_pro');
  assert.equal(getPlanCouponId('agence', { STRIPE_COUPON_AGENCY_3M: 'coupon_agency' }), 'coupon_agency');
  assert.equal(getPlanCouponId('pro', { STRIPE_COUPON_PRO: 'coupon_pro' }), 'coupon_pro');
  assert.equal(getPlanCouponId('agence', { STRIPE_COUPON_SCALE: 'coupon_scale' }), 'coupon_scale');
  assert.equal(publicPlans().find(plan => plan.id === 'pro').promoPriceLabel, '49,99 €/mois');
  assert.equal(Object.hasOwn(publicPlans().find(plan => plan.id === 'pro'), 'couponEnvironmentKey'), false);
});

test('Free draft quota is lifetime-limited and paid dossier/export quotas are atomic', async t => {
  const { database, auth, account, principal, billing } = await setup(t);
  assert.deepEqual([
    await billing.consumeFreeDraft(principal),
    await billing.consumeFreeDraft(principal),
    await billing.consumeFreeDraft(principal),
    await billing.consumeFreeDraft(principal)
  ], [1, 2, 3, null]);

  await database.query(
    'UPDATE subscriptions SET plan_id = ?, status = ? WHERE workspace_id = ?',
    ['pro', 'active', principal.billingWorkspaceId]
  );
  const paidPrincipal = await auth.principalFromRequest({
    headers: { cookie: `aegis7_session=${account.token}` }
  });
  const results = await Promise.all(Array.from(
    { length: 30 },
    () => billing.consumePaidDossier(paidPrincipal, paidPrincipal.plan)
  ));
  assert.equal(results.filter(Boolean).length, 25);
  assert.equal(results.filter(result => result === null).length, 5);
  const status = await billing.status(paidPrincipal);
  assert.equal(status.usage.completeDossiersThisMonth, 25);
  assert.equal(status.usage.completeExportsThisMonth, 25);
});

test('checkout uses the configured price and verification rejects another user’s session', async t => {
  const environment = { STRIPE_PRICE_PRO_MONTHLY: 'price_pro_test' };
  const database = await Database.open({ sqlitePath: ':memory:', nodeEnv: 'test' });
  t.after(() => database.close());
  const auth = new AuthService({ database });
  const account = await auth.signup({ email: 'checkout@example.test', password: 'Strong-Aegis-Password-2030!' });
  const principal = await auth.principalFromRequest({
    headers: { cookie: `aegis7_session=${account.token}` }
  });
  let checkoutParameters;
  const stripe = {
    checkout: {
      sessions: {
        create: async parameters => {
          checkoutParameters = parameters;
          return { url: 'https://checkout.stripe.test/session' };
        },
        retrieve: async () => ({
          client_reference_id: 'another-user',
          metadata: { user_id: 'another-user', workspace_id: principal.billingWorkspaceId }
        })
      }
    },
    billingPortal: {
      sessions: {
        create: async parameters => ({ url: `https://billing.stripe.test/${parameters.customer}` })
      }
    }
  };
  const billing = new BillingService({ database, stripe, environment });
  assert.deepEqual(await billing.checkout('pro', principal, 'https://app.example.test'), {
    url: 'https://checkout.stripe.test/session'
  });
  assert.equal(checkoutParameters.line_items[0].price, 'price_pro_test');
  assert.equal(checkoutParameters.allow_promotion_codes, true);
  assert.equal(checkoutParameters.discounts, undefined);
  assert.equal(checkoutParameters.subscription_data.metadata.workspace_id, principal.billingWorkspaceId);
  assert.match(checkoutParameters.success_url, /session_id=\{CHECKOUT_SESSION_ID\}$/);
  await assert.rejects(
    billing.verifyCheckout('cs_test_ValidSession123', principal),
    error => error.status === 403
  );
  await database.query(
    'UPDATE subscriptions SET stripe_customer_id = ? WHERE workspace_id = ?',
    ['cus_checkout_test', principal.billingWorkspaceId]
  );
  assert.deepEqual(await billing.portal(principal, 'https://app.example.test/account'), {
    url: 'https://billing.stripe.test/cus_checkout_test'
  });
});

test('checkout applies the configured coupon instead of enabling promotion codes', async t => {
  const { database, principal } = await setup(t);
  const captured = [];
  const stripe = {
    checkout: { sessions: { create: async parameters => {
      captured.push(parameters);
      return { url: 'https://checkout.stripe.test/session' };
    } } }
  };
  const billing = new BillingService({
    database,
    stripe,
    environment: {
      STRIPE_PRICE_PRO: 'price_pro_test',
      STRIPE_COUPON_PRO: 'coupon_pro_test',
      STRIPE_PRICE_SCALE: 'price_scale_test',
      STRIPE_COUPON_SCALE: 'coupon_scale_test'
    }
  });
  await billing.checkout('pro', principal, 'https://app.example.test');
  assert.deepEqual(captured[0].discounts, [{ coupon: 'coupon_pro_test' }]);
  assert.equal(Object.hasOwn(captured[0], 'allow_promotion_codes'), false);
  assert.equal(captured[0].line_items[0].price, 'price_pro_test');
  await billing.checkout('agence', principal, 'https://app.example.test');
  assert.deepEqual(captured[1].discounts, [{ coupon: 'coupon_scale_test' }]);
  assert.equal(captured[1].line_items[0].price, 'price_scale_test');
  assert.equal(Object.hasOwn(captured[1], 'allow_promotion_codes'), false);
});

test('Stripe events are recorded idempotently and invoice payment resets monthly usage once', async t => {
  const { database, billing, principal } = await setup(t);
  const checkoutEvent = {
    id: 'evt_checkout_once',
    type: 'checkout.session.completed',
    data: {
      object: {
        mode: 'subscription',
        payment_status: 'paid',
        customer: 'cus_aegis_test',
        subscription: 'sub_aegis_test',
        metadata: {
          user_id: principal.id,
          workspace_id: principal.billingWorkspaceId,
          plan_id: 'pro'
        }
      }
    }
  };
  assert.deepEqual(await billing.handleWebhook(checkoutEvent), { duplicate: false });
  assert.deepEqual(await billing.handleWebhook(checkoutEvent), { duplicate: true });

  await database.query(
    `INSERT INTO usage_counters (workspace_id, metric, period_key, count, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
    [principal.billingWorkspaceId, 'complete_dossiers', new Date().toISOString().slice(0, 7), 7, new Date().toISOString()]
  );
  const invoiceEvent = {
    id: 'evt_invoice_once',
    type: 'invoice.paid',
    data: { object: { subscription: 'sub_aegis_test' } }
  };
  assert.deepEqual(await billing.handleWebhook(invoiceEvent), { duplicate: false });
  assert.deepEqual(await billing.handleWebhook(invoiceEvent), { duplicate: true });
  const counter = await database.query(
    'SELECT count FROM usage_counters WHERE workspace_id = ? AND metric = ?',
    [principal.billingWorkspaceId, 'complete_dossiers']
  );
  assert.equal(counter.rows[0].count, 0);
  const eventCount = await database.query('SELECT COUNT(*) AS count FROM stripe_events');
  assert.equal(eventCount.rows[0].count, 2);
});

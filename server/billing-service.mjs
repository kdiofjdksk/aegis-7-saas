import { randomUUID, timingSafeEqual } from 'node:crypto';
import { findPlanByPriceId, getPlanCouponId, getPlanPriceId, plans } from './plans.config.mjs';

function httpError(message, status) {
  return Object.assign(new Error(message), { status, publicMessage: message });
}

function stripeId(value) {
  return typeof value === 'string' ? value : value?.id || null;
}

function monthKey(date = new Date()) {
  return date.toISOString().slice(0, 7);
}

function subscriptionPlan(subscription, environment) {
  const metadataPlan = subscription?.metadata?.plan_id;
  if (metadataPlan && plans[metadataPlan] && metadataPlan !== 'free') return plans[metadataPlan];
  const priceId = subscription?.items?.data?.[0]?.price?.id;
  return findPlanByPriceId(priceId, environment);
}

class QuotaReached extends Error {}

export class BillingService {
  constructor({ database, stripe = null, webhookSecret = '', environment = process.env } = {}) {
    if (!database) throw new TypeError('A database is required.');
    this.database = database;
    this.stripe = stripe;
    this.webhookSecret = webhookSecret;
    this.environment = environment;
  }

  requireStripe() {
    if (!this.stripe) throw httpError('La facturation n’est pas configurée pour le moment.', 503);
    return this.stripe;
  }

  canUseTestPlans(principal) {
    const configuredToken = this.environment.BILLING_TESTER_ACCESS_TOKEN?.trim() || '';
    if (configuredToken.length < 32) return false;
    const principalEmail = typeof principal?.email === 'string'
      ? principal.email.trim().toLowerCase()
      : '';
    const authorizedEmails = (this.environment.BILLING_TESTER_EMAILS || '')
      .split(',')
      .map(email => email.trim().toLowerCase())
      .filter(Boolean);
    return authorizedEmails.includes(principalEmail);
  }

  async activateTestPlan(planId, principal, accessToken) {
    const configuredToken = this.environment.BILLING_TESTER_ACCESS_TOKEN?.trim() || '';
    if (!this.canUseTestPlans(principal)) {
      throw httpError('L’accès test n’est pas disponible pour ce compte.', 403);
    }
    if (typeof accessToken !== 'string' || accessToken.length > 256) {
      throw httpError('Code d’accès test invalide.', 403);
    }
    const supplied = Buffer.from(accessToken);
    const expected = Buffer.from(configuredToken);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      throw httpError('Code d’accès test invalide.', 403);
    }
    const plan = plans[planId];
    if (!plan || plan.id === 'free') throw httpError('Sélectionnez un plan payant valide.', 400);

    const existing = await this.database.query(
      'SELECT stripe_customer_id, stripe_subscription_id FROM subscriptions WHERE workspace_id = ?',
      [principal.billingWorkspaceId]
    );
    if (existing.rows[0]?.stripe_customer_id || existing.rows[0]?.stripe_subscription_id) {
      throw httpError('Ce compte est déjà lié à un abonnement Stripe.', 409);
    }
    await this.database.query(
      `INSERT INTO subscriptions (workspace_id, stripe_customer_id, stripe_subscription_id, plan_id, status, current_period_end, updated_at)
       VALUES (?, NULL, NULL, ?, 'active', NULL, ?)
       ON CONFLICT (workspace_id) DO UPDATE SET
         stripe_customer_id = NULL,
         stripe_subscription_id = NULL,
         plan_id = excluded.plan_id,
         status = excluded.status,
         current_period_end = NULL,
         updated_at = excluded.updated_at`,
      [principal.billingWorkspaceId, plan.id, new Date().toISOString()]
    );
    return { plan: { id: plan.id, name: plan.name }, testOnly: true };
  }

  async checkout(planId, principal, appUrl) {
    const stripe = this.requireStripe();
    const plan = plans[planId];
    if (!plan || plan.id === 'free') throw httpError('Sélectionnez un abonnement payant valide.', 400);
    const price = getPlanPriceId(planId, this.environment);
    if (!price) throw httpError('Ce plan n’est pas encore configuré pour le paiement.', 503);
    const existing = await this.database.query(
      'SELECT stripe_customer_id FROM subscriptions WHERE workspace_id = ?',
      [principal.billingWorkspaceId]
    );
    const metadata = {
      user_id: principal.id,
      workspace_id: principal.billingWorkspaceId,
      plan_id: plan.id
    };
    const successUrl = new URL('/account', appUrl);
    successUrl.searchParams.set('checkout', 'success');
    const cancelUrl = new URL('/pricing', appUrl);
    cancelUrl.searchParams.set('checkout', 'cancelled');
    const coupon = getPlanCouponId(planId, this.environment);
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      line_items: [{ price, quantity: 1 }],
      client_reference_id: principal.id,
      metadata,
      subscription_data: { metadata },
      success_url: `${successUrl.toString()}&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: cancelUrl.toString(),
      ...(coupon
        ? { discounts: [{ coupon }] }
        : { allow_promotion_codes: true }),
      ...(existing.rows[0]?.stripe_customer_id
        ? { customer: existing.rows[0].stripe_customer_id }
        : { customer_email: principal.email })
    });
    if (!session.url) throw httpError('Stripe n’a pas renvoyé de lien de paiement.', 502);
    return { url: session.url };
  }

  async verifyCheckout(sessionId, principal) {
    const stripe = this.requireStripe();
    if (typeof sessionId !== 'string' || !/^cs_(?:test|live)_[A-Za-z0-9]+$/.test(sessionId)) {
      throw httpError('La session de paiement est invalide.', 400);
    }
    const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ['subscription'] });
    if (session.client_reference_id !== principal.id
      || session.metadata?.user_id !== principal.id
      || session.metadata?.workspace_id !== principal.billingWorkspaceId) {
      throw httpError('Cette session de paiement ne correspond pas à votre espace.', 403);
    }
    if (session.mode !== 'subscription' || session.status !== 'complete'
      || !['paid', 'no_payment_required'].includes(session.payment_status)) {
      throw httpError('Le paiement n’est pas confirmé.', 409);
    }
    const subscription = typeof session.subscription === 'string'
      ? await stripe.subscriptions.retrieve(session.subscription)
      : session.subscription;
    if (!subscription) throw httpError('L’abonnement associé est introuvable.', 409);
    await this.persistSubscription(subscription, session.metadata.workspace_id, session.customer);
    return { verified: true, plan: plans[subscriptionPlan(subscription, this.environment)?.id || session.metadata.plan_id]?.id || 'free' };
  }

  async portal(principal, returnUrl) {
    const stripe = this.requireStripe();
    const result = await this.database.query(
      'SELECT stripe_customer_id FROM subscriptions WHERE workspace_id = ?',
      [principal.billingWorkspaceId]
    );
    const customer = result.rows[0]?.stripe_customer_id;
    if (!customer) throw httpError('Aucun client Stripe n’est associé à cet abonnement.', 404);
    const session = await stripe.billingPortal.sessions.create({ customer, return_url: returnUrl });
    return { url: session.url };
  }

  async status(principal) {
    const [subscriptionResult, draftResult, dossierResult, exportResult] = await Promise.all([
      this.database.query(
        'SELECT plan_id, status, current_period_end, stripe_customer_id, stripe_subscription_id FROM subscriptions WHERE workspace_id = ?',
        [principal.billingWorkspaceId]
      ),
      this.database.query(
        'SELECT count FROM usage_counters WHERE workspace_id = ? AND metric = ? AND period_key = ?',
        [principal.billingWorkspaceId, 'drafts', 'lifetime']
      ),
      this.database.query(
        'SELECT count FROM usage_counters WHERE workspace_id = ? AND metric = ? AND period_key = ?',
        [principal.billingWorkspaceId, 'complete_dossiers', monthKey()]
      ),
      this.database.query(
        'SELECT count FROM usage_counters WHERE workspace_id = ? AND metric = ? AND period_key = ?',
        [principal.billingWorkspaceId, 'complete_exports', monthKey()]
      )
    ]);
    const subscription = subscriptionResult.rows[0];
    const planId = subscription
      && ['active', 'trialing'].includes(subscription.status)
      && plans[subscription.plan_id]
      ? subscription.plan_id
      : plans.free.id;
    const plan = plans[planId];
    return {
      plan: {
        id: plan.id,
        name: plan.name,
        monthlyPriceCents: plan.monthlyPriceCents,
        priceLabel: plan.priceLabel,
        includedPerMonth: plan.includedPerMonth,
        fullExportsPerMonth: plan.fullExportsPerMonth,
        members: plan.members,
        multiWorkspace: plan.multiWorkspace,
        whiteLabelPdf: plan.whiteLabelPdf
      },
      testOnly: Boolean(subscription
        && !subscription.stripe_customer_id
        && !subscription.stripe_subscription_id
        && subscription.plan_id !== plans.free.id),
      status: subscription?.status || 'active',
      currentPeriodEnd: subscription?.current_period_end || null,
      usage: {
        draftsLifetime: Number(draftResult.rows[0]?.count || 0),
        draftsLifetimeLimit: plan.draftsLifetime,
        completeDossiersThisMonth: Number(dossierResult.rows[0]?.count || 0),
        completeDossiersMonthlyLimit: plan.includedPerMonth,
        completeExportsThisMonth: Number(exportResult.rows[0]?.count || 0),
        completeExportsMonthlyLimit: plan.fullExportsPerMonth
      }
    };
  }

  async consumeFreeDraft(principal) {
    try {
      return await this.incrementLimitedCounter(principal.billingWorkspaceId, 'drafts', 'lifetime', plans.free.draftsLifetime);
    } catch (error) {
      if (error instanceof QuotaReached) return null;
      throw error;
    }
  }

  async consumePaidDossier(principal, planId) {
    const plan = plans[planId];
    if (!plan?.gemini || !plan.includedPerMonth) throw httpError('Ce plan ne permet pas la génération complète.', 403);
    const period = monthKey();
    try {
      return await this.database.transaction(async tx => {
        const dossier = await this.incrementCounter(tx, principal.billingWorkspaceId, 'complete_dossiers', period, plan.includedPerMonth);
        const exportCount = await this.incrementCounter(tx, principal.billingWorkspaceId, 'complete_exports', period, plan.fullExportsPerMonth);
        return { dossiers: dossier, exports: exportCount };
      });
    } catch (error) {
      if (error instanceof QuotaReached) return null;
      throw error;
    }
  }

  async incrementLimitedCounter(workspaceId, metric, period, limit) {
    const result = await this.database.transaction(tx => this.incrementCounter(tx, workspaceId, metric, period, limit));
    return result;
  }

  async incrementCounter(tx, workspaceId, metric, period, limit) {
    const result = await tx.query(
      `INSERT INTO usage_counters (workspace_id, metric, period_key, count, updated_at)
       VALUES (?, ?, ?, 1, ?)
       ON CONFLICT (workspace_id, metric, period_key)
       DO UPDATE SET count = usage_counters.count + 1, updated_at = excluded.updated_at
       WHERE usage_counters.count < ?
       RETURNING count`,
      [workspaceId, metric, period, new Date().toISOString(), limit]
    );
    if (!result.rows[0]) throw new QuotaReached();
    return Number(result.rows[0].count);
  }

  async handleWebhook(event) {
    if (!event || typeof event.id !== 'string' || typeof event.type !== 'string' || !event.data?.object) {
      throw httpError('Événement Stripe invalide.', 400);
    }
    return this.database.transaction(async tx => {
      const now = new Date().toISOString();
      const inserted = await tx.query(
        `INSERT INTO stripe_events (event_id, event_type, received_at, processed_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [event.id, event.type, now, now]
      );
      if (!inserted.rows[0]) return { duplicate: true };

      const object = event.data.object;
      if (event.type === 'checkout.session.completed') {
        await this.applyCheckoutEvent(tx, object);
      } else if (['customer.subscription.created', 'customer.subscription.updated'].includes(event.type)) {
        const plan = subscriptionPlan(object, this.environment);
        if (plan && object.metadata?.workspace_id) {
          await this.persistSubscription(object, object.metadata.workspace_id, object.customer, tx);
        }
      } else if (event.type === 'customer.subscription.deleted') {
        await this.cancelSubscription(tx, object);
      } else if (event.type === 'invoice.paid') {
        await this.resetMonthlyUsage(tx, object);
      } else if (event.type === 'invoice.payment_failed') {
        await this.markPastDue(tx, object);
      }
      return { duplicate: false };
    });
  }

  async applyCheckoutEvent(tx, session) {
    if (session.mode !== 'subscription' || !session.metadata?.workspace_id
      || !session.metadata?.user_id || !plans[session.metadata.plan_id]) return;
    const member = await tx.query(
      'SELECT 1 FROM workspace_members WHERE workspace_id = ? AND user_id = ?',
      [session.metadata.workspace_id, session.metadata.user_id]
    );
    if (!member.rows[0]) return;
    const status = ['paid', 'no_payment_required'].includes(session.payment_status) ? 'active' : 'incomplete';
    await this.persistSubscription({
      id: stripeId(session.subscription),
      status,
      metadata: session.metadata,
      current_period_end: null
    }, session.metadata.workspace_id, session.customer, tx, session.metadata.plan_id);
  }

  async persistSubscription(subscription, workspaceId, customerId, tx = null, forcedPlanId = null) {
    if (typeof workspaceId !== 'string' || !workspaceId) return;
    const plan = forcedPlanId
      ? plans[forcedPlanId]
      : subscriptionPlan(subscription, this.environment);
    if (!plan || plan.id === 'free') return;
    const now = new Date().toISOString();
    const periodEnd = Number.isFinite(subscription.current_period_end)
      ? new Date(subscription.current_period_end * 1000).toISOString()
      : null;
    const query = tx ? tx.query.bind(tx) : this.database.query.bind(this.database);
    await query(
      `INSERT INTO subscriptions (workspace_id, stripe_customer_id, stripe_subscription_id, plan_id, status, current_period_end, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace_id) DO UPDATE SET
         stripe_customer_id = excluded.stripe_customer_id,
         stripe_subscription_id = excluded.stripe_subscription_id,
         plan_id = excluded.plan_id,
         status = excluded.status,
         current_period_end = excluded.current_period_end,
         updated_at = excluded.updated_at`,
      [
        workspaceId,
        stripeId(customerId),
        stripeId(subscription.id),
        plan.id,
        subscription.status || 'active',
        periodEnd,
        now
      ]
    );
  }

  async cancelSubscription(tx, subscription) {
    const id = stripeId(subscription.id);
    if (!id) return;
    await tx.query(
      `UPDATE subscriptions SET plan_id = ?, status = ?, current_period_end = ?, updated_at = ?
       WHERE stripe_subscription_id = ?`,
      [plans.free.id, 'canceled', null, new Date().toISOString(), id]
    );
  }

  async markPastDue(tx, invoice) {
    const subscriptionId = stripeId(invoice.subscription || invoice.parent?.subscription_details?.subscription);
    if (!subscriptionId) return;
    await tx.query(
      'UPDATE subscriptions SET status = ?, updated_at = ? WHERE stripe_subscription_id = ?',
      ['past_due', new Date().toISOString(), subscriptionId]
    );
  }

  async resetMonthlyUsage(tx, invoice) {
    const subscriptionId = stripeId(invoice.subscription || invoice.parent?.subscription_details?.subscription);
    if (!subscriptionId) return;
    const subscription = await tx.query(
      'SELECT workspace_id FROM subscriptions WHERE stripe_subscription_id = ?',
      [subscriptionId]
    );
    const workspaceId = subscription.rows[0]?.workspace_id;
    if (!workspaceId) return;
    await tx.query(
      `UPDATE usage_counters SET count = 0, updated_at = ?
       WHERE workspace_id = ? AND metric IN (?, ?) AND period_key = ?`,
      [new Date().toISOString(), workspaceId, 'complete_dossiers', 'complete_exports', monthKey()]
    );
  }
}

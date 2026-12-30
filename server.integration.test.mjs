import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer as createTcpServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import Stripe from 'stripe';

const root = dirname(fileURLToPath(import.meta.url));

async function getFreePort() {
  const listener = createTcpServer();
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return port;
}

async function startServer(t, { stripe = false, environment = {} } = {}) {
  const port = await getFreePort();
  const env = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(port),
    NODE_ENV: 'test',
    PUBLIC_APP_URL: `http://127.0.0.1:${port}`,
    SQLITE_PATH: ':memory:',
    DATABASE_URL: '',
    GEMINI_API_KEY: '',
    GOOGLE_API_KEY: '',
    STRIPE_SECRET_KEY: stripe ? 'sk_test_aegis' : '',
    STRIPE_WEBHOOK_SECRET: stripe ? 'whsec_aegis_test_secret' : '',
    ...environment
  };
  delete env.RENDER_EXTERNAL_HOSTNAME;
  const child = spawn(process.execPath, [join(root, 'server.mjs')], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  t.after(() => {
    if (!child.killed) child.kill();
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Server exited before ready: ${output}`);
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return { baseUrl, child, output: () => output };
    } catch {
      await delay(50);
    }
  }
  throw new Error(`Server did not become ready: ${output}`);
}

test('real HTTP smoke: starts without Gemini or Stripe keys and serves the static demo', async t => {
  const { baseUrl } = await startServer(t);
  const response = await fetch(`${baseUrl}/api/demo/dossier`);
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.case.orderId, 'DEMO-A7-001');
  assert.equal(payload.case.amount, 249);
  assert.equal(payload.case.network, 'Visa');
  assert.equal(payload.case.reason, '13.1');
  assert.equal(payload.case.carrier, 'Colissimo');
  assert.equal(payload.dossier.engineUsed, 'deterministic');
  assert.equal(payload.dossier.evidenceScore, 90);
});

test('public legal pages render configured details safely and landing links to pricing and legal pages', async t => {
  const { baseUrl } = await startServer(t, {
    environment: {
      COMPANY_NAME: '<AEGIS & Co>',
      COMPANY_SIRET: '123 456 789 00012',
      COMPANY_ADDRESS: '1 rue <du Test>',
      SUPPORT_EMAIL: 'support@example.test'
    }
  });
  const landing = await fetch(baseUrl);
  const landingHtml = await landing.text();
  assert.equal(landing.status, 200);
  for (const link of ['/pricing', '/mentions-legales', '/cgv', '/confidentialite']) {
    assert.ok(landingHtml.includes(`href="${link}"`), `Landing footer should link to ${link}`);
  }

  for (const [path, title] of [
    ['/mentions-legales', 'Mentions légales'],
    ['/cgv', 'Conditions générales de vente'],
    ['/confidentialite', 'Politique de confidentialité']
  ]) {
    const response = await fetch(`${baseUrl}${path}`);
    const html = await response.text();
    assert.equal(response.status, 200, `${path} should be public`);
    assert.ok(html.includes(`<h1>${title}</h1>`));
    assert.ok(html.includes('&lt;AEGIS &amp; Co&gt;'));
    assert.ok(html.includes('123 456 789 00012'));
    assert.ok(html.includes('1 rue &lt;du Test&gt;'));
    assert.ok(html.includes('support@example.test'));
    assert.ok(!html.includes('<AEGIS & Co>'));
    if (path === '/cgv') {
      assert.ok(html.includes('Starter :</strong> 21,99 €/mois.'));
      assert.ok(html.includes('pendant 3 mois, puis 59,99 €/mois sans engagement'));
      assert.ok(html.includes('pendant 3 mois, puis 189,00 €/mois sans engagement'));
    }
  }
  const planResponse = await fetch(`${baseUrl}/api/plans`);
  const { plans } = await planResponse.json();
  assert.equal(plans.find(plan => plan.id === 'starter').priceLabel, '21,99 €/mois');
  assert.equal(plans.find(plan => plan.id === 'starter').promoPriceLabel, undefined);
  assert.equal(plans.find(plan => plan.id === 'pro').priceLabel, '59,99 €/mois');
  assert.equal(plans.find(plan => plan.id === 'pro').promoPriceLabel, '49,99 €/mois');
  assert.equal(plans.find(plan => plan.id === 'agence').priceLabel, '189,00 €/mois');
  assert.equal(plans.find(plan => plan.id === 'agence').promoPriceLabel, '127,00 €/mois');
});

test('private billing tester can activate plans without Stripe, but other accounts cannot', async t => {
  const accessToken = 'test-secret-with-at-least-thirty-two-characters';
  const { baseUrl } = await startServer(t, {
    environment: {
      BILLING_TESTER_EMAILS: 'billing-tester@example.test',
      BILLING_TESTER_ACCESS_TOKEN: accessToken
    }
  });
  async function signup(email) {
    const response = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ email, password: 'Strong-Aegis-Password-2030!' })
    });
    assert.equal(response.status, 201);
    return response.headers.get('set-cookie').split(';')[0];
  }

  const testerCookie = await signup('billing-tester@example.test');
  const testerProfile = await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie: testerCookie } });
  assert.equal((await testerProfile.json()).testPlanAccess, true);

  const activate = token => fetch(`${baseUrl}/api/billing/test-plan`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl, cookie: testerCookie },
    body: JSON.stringify({ planId: 'pro', accessToken: token })
  });
  assert.equal((await activate('incorrect-access-token')).status, 403);
  const activated = await activate(accessToken);
  assert.equal(activated.status, 200);
  assert.deepEqual(await activated.json(), { plan: { id: 'pro', name: 'Pro' }, testOnly: true });

  const statusResponse = await fetch(`${baseUrl}/api/billing/status`, { headers: { cookie: testerCookie } });
  const billing = await statusResponse.json();
  assert.equal(billing.plan.id, 'pro');
  assert.equal(billing.testOnly, true);

  const ordinaryCookie = await signup('ordinary-user@example.test');
  const ordinaryProfile = await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie: ordinaryCookie } });
  assert.equal((await ordinaryProfile.json()).testPlanAccess, false);
  const denied = await fetch(`${baseUrl}/api/billing/test-plan`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl, cookie: ordinaryCookie },
    body: JSON.stringify({ planId: 'agence', accessToken })
  });
  assert.equal(denied.status, 403);
});

test('real HTTP smoke: POST /api/generate falls back with HTTP 200 for the unauthenticated free plan', async t => {
  const { baseUrl } = await startServer(t);
  const response = await fetch(`${baseUrl}/api/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({
      orderId: 'HTTP-SMOKE-01',
      network: 'Visa',
      reason: '13.1',
      amount: 249,
      currency: 'EUR',
      deadline: '2027-01-15',
      orderDate: '2026-12-10',
      deliveryDate: '',
      carrier: 'Colissimo',
      trackingNumber: 'TRACK-SMOKE-01',
      customerCommunications: '',
      evidence: []
    })
  });
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.dossier.engineUsed, 'deterministic_fallback');
  assert.equal(payload.dossier.fallbackReason, 'plan_not_paid');
  assert.equal(payload.dossier.accessLevel, 'preview');
  assert.equal(payload.dossier.letter, undefined);
  assert.equal(payload.dossier.evidenceAudit.length, 1);
  assert.equal(payload.dossier.evidenceAudit[0].status, 'MANQUANTE');
  assert.equal(payload.dossier.checklist.toCollect.length, 1);
});

test('real HTTP smoke: invalid payloads and PAN data receive safe 400 responses', async t => {
  const { baseUrl } = await startServer(t);
  const invalid = await fetch(`${baseUrl}/api/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ amount: '249' })
  });
  assert.equal(invalid.status, 400);

  const pan = await fetch(`${baseUrl}/api/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({
      orderId: 'HTTP-PAN-01',
      network: 'Visa',
      reason: '13.1',
      amount: 249,
      currency: 'EUR',
      deadline: '2027-01-15',
      orderDate: '2026-12-10',
      customerCommunications: 'Card number 4111 1111 1111 1111'
    })
  });
  const errorText = await pan.text();
  assert.equal(pan.status, 400);
  assert.match(errorText, /numéros de carte/i);
  assert.doesNotMatch(errorText, /GOOGLE_API_KEY|GEMINI_API_KEY|\.env|stacktrace/i);
});

test('generation rate limiter blocks the ninth request in its 15-minute window', async t => {
  const { baseUrl } = await startServer(t);
  let ninth;
  for (let index = 1; index <= 9; index += 1) {
    const response = await fetch(`${baseUrl}/api/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({
        orderId: `RATE-LIMIT-${index}`,
        network: 'Visa',
        reason: '13.1',
        amount: 249,
        currency: 'EUR',
        deadline: '2027-01-15',
        orderDate: '2026-12-10',
        evidence: []
      })
    });
    if (index === 9) ninth = response;
    else await response.arrayBuffer();
  }
  assert.equal(ninth.status, 429);
  assert.match((await ninth.json()).error, /réessayez plus tard/i);

  for (let index = 1; index <= 9; index += 1) {
    const response = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ email: `unknown-${index}@example.test`, password: 'wrong-password' })
    });
    if (index < 9) assert.equal(response.status, 401);
    else {
      assert.equal(response.status, 429);
      assert.match((await response.json()).error, /réessayez plus tard/i);
    }
  }
});

async function signup(baseUrl, email) {
  const response = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ email, password: 'Aegis-Secure-Passphrase-2030!' })
  });
  return { response, payload: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] };
}

test('auth creates a workspace and cross-workspace dispute reads are denied', async t => {
  const { baseUrl } = await startServer(t);
  const owner = await signup(baseUrl, 'owner@example.test');
  const other = await signup(baseUrl, 'other@example.test');
  assert.equal(owner.response.status, 201);
  assert.match(owner.response.headers.get('set-cookie'), /HttpOnly/i);
  assert.match(owner.response.headers.get('set-cookie'), /SameSite=Lax/i);
  assert.equal(other.response.status, 201);

  const imported = await fetch(`${baseUrl}/api/disputes/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl, cookie: owner.cookie },
    body: JSON.stringify({
      cases: [{
        id: 'local-case-1',
        orderId: 'OWNER-ORDER-001',
        network: 'Visa',
        reasonCode: '13.1',
        amount: 249,
        currency: 'EUR',
        orderDate: '2026-12-10',
        dueDate: '2027-01-15',
        carrier: 'Colissimo',
        trackingNumber: 'TRACK-001',
        evidence: []
      }]
    })
  });
  const importResult = await imported.json();
  assert.equal(imported.status, 200);
  assert.equal(importResult.imported, 1);

  const ownerList = await fetch(`${baseUrl}/api/disputes`, { headers: { cookie: owner.cookie } });
  const ownerData = await ownerList.json();
  assert.equal(ownerData.disputes.length, 1);
  const otherRead = await fetch(`${baseUrl}/api/disputes/${ownerData.disputes[0].id}`, { headers: { cookie: other.cookie } });
  assert.equal(otherRead.status, 404);
  const forcedWorkspace = await fetch(`${baseUrl}/api/disputes`, {
    headers: { cookie: other.cookie, 'x-workspace-id': owner.payload.workspaceId }
  });
  assert.equal(forcedWorkspace.status, 403);
});

test('Stripe webhook consumes the raw signed body and is idempotent', async t => {
  const { baseUrl } = await startServer(t, { stripe: true });
  const account = await signup(baseUrl, 'billing@example.test');
  const stripe = new Stripe('sk_test_aegis');
  const secret = 'whsec_aegis_test_secret';
  const event = {
    id: 'evt_aegis_checkout_idempotence',
    object: 'event',
    api_version: null,
    created: Math.floor(Date.now() / 1000),
    data: {
      object: {
        id: 'cs_test_aegis',
        object: 'checkout.session',
        mode: 'subscription',
        payment_status: 'paid',
        client_reference_id: account.payload.user.id,
        customer: 'cus_aegis_1',
        subscription: 'sub_aegis_1',
        metadata: {
          user_id: account.payload.user.id,
          workspace_id: account.payload.workspaceId,
          plan_id: 'pro'
        }
      }
    },
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    type: 'checkout.session.completed'
  };
  const rawBody = JSON.stringify(event);
  const signature = stripe.webhooks.generateTestHeaderString({ payload: rawBody, secret });
  const invalidSignature = await fetch(`${baseUrl}/api/webhooks/stripe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': 'invalid' },
    body: rawBody
  });
  assert.equal(invalidSignature.status, 400);
  const postWebhook = () => fetch(`${baseUrl}/api/webhooks/stripe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': signature },
    body: rawBody
  });

  const first = await postWebhook();
  assert.deepEqual(await first.json(), { received: true, duplicate: false });
  const duplicate = await postWebhook();
  assert.deepEqual(await duplicate.json(), { received: true, duplicate: true });
  const me = await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie: account.cookie } });
  const profile = await me.json();
  assert.equal(profile.billing.plan.id, 'pro');
  assert.equal(profile.billing.usage.completeDossiersMonthlyLimit, 25);
});

test('Stripe remains optional at boot and checkout reports a configuration error', async t => {
  const { baseUrl } = await startServer(t);
  const account = await signup(baseUrl, 'no-stripe@example.test');
  const status = await fetch(`${baseUrl}/api/billing/status`, { headers: { cookie: account.cookie } });
  assert.equal(status.status, 200);
  assert.equal((await status.json()).plan.id, 'free');
  const checkout = await fetch(`${baseUrl}/api/billing/checkout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl, cookie: account.cookie },
    body: JSON.stringify({ planId: 'pro' })
  });
  assert.equal(checkout.status, 503);
  assert.match((await checkout.json()).error, /facturation n’est pas configurée/i);
});

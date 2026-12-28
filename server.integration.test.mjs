import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer as createTcpServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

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

async function startServer(t) {
  const port = await getFreePort();
  const env = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(port),
    GEMINI_API_KEY: '',
    GOOGLE_API_KEY: ''
  };
  delete env.RENDER_EXTERNAL_HOSTNAME;
  delete env.STRIPE_SECRET_KEY;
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
  for (let attempt = 0; attempt < 60; attempt += 1) {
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

test('real HTTP smoke: POST /api/generate falls back with HTTP 200 for the unauthenticated free plan', async t => {
  const { baseUrl } = await startServer(t);
  const response = await fetch(`${baseUrl}/api/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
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
  assert.equal(payload.dossier.letter.sections.length, 5);
  assert.equal(payload.dossier.financial.grossAmount, 249);
});

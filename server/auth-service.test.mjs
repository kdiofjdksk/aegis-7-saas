import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import test from 'node:test';
import { AuthService } from './auth-service.mjs';
import { Database } from './database.mjs';

async function setup(t, options = {}) {
  const database = await Database.open({ sqlitePath: ':memory:', nodeEnv: 'test' });
  t.after(() => database.close());
  return {
    database,
    auth: new AuthService({ database, ...options })
  };
}

function requestWithToken(token) {
  return { headers: { cookie: `aegis7_session=${token}` } };
}

test('sign-up hashes passwords with bcrypt cost 12 and stores only an opaque session hash', async t => {
  const { database, auth } = await setup(t);
  const result = await auth.signup({
    email: '  Merchant@Example.test ',
    password: 'Strong-Aegis-Password-2030!'
  });
  const user = (await database.query('SELECT email, password_hash FROM users WHERE id = ?', [result.user.id])).rows[0];
  const session = (await database.query('SELECT token_hash FROM sessions WHERE user_id = ?', [result.user.id])).rows[0];

  assert.equal(user.email, 'merchant@example.test');
  assert.equal(await bcrypt.getRounds(user.password_hash), 12);
  assert.notEqual(user.password_hash, 'Strong-Aegis-Password-2030!');
  assert.notEqual(session.token_hash, result.token);
  assert.match(auth.sessionCookie(result.token), /HttpOnly/);
  assert.match(auth.sessionCookie(result.token), /SameSite=Lax/);
  assert.doesNotMatch(auth.sessionCookie(result.token), /Secure/);
  assert.match(new AuthService({ database, secureCookies: true }).sessionCookie(result.token), /Secure/);
  assert.equal((await database.query('SELECT COUNT(*) AS count FROM workspace_members')).rows[0].count, 1);
});

test('login rejects invalid credentials and returns a usable server-side session for valid credentials', async t => {
  const { auth } = await setup(t);
  const created = await auth.signup({ email: 'login@example.test', password: 'Strong-Aegis-Password-2030!' });
  const loggedIn = await auth.login({ email: 'LOGIN@example.test', password: 'Strong-Aegis-Password-2030!' });
  const principal = await auth.principalFromRequest(requestWithToken(loggedIn.token));

  assert.equal(principal.id, created.user.id);
  assert.equal(principal.plan, 'free');
  await assert.rejects(auth.login({ email: 'login@example.test', password: 'wrong-password' }), error => error.status === 401);
  await assert.rejects(auth.login({ email: 'absent@example.test', password: 'wrong-password' }), error => error.status === 401);
});

test('rejects duplicate email and weak passwords', async t => {
  const { auth } = await setup(t);
  await assert.rejects(auth.signup({ email: 'bad@example.test', password: 'short' }), error => error.status === 400);
  await auth.signup({ email: 'exists@example.test', password: 'Strong-Aegis-Password-2030!' });
  await assert.rejects(
    auth.signup({ email: 'EXISTS@example.test', password: 'Strong-Aegis-Password-2030!' }),
    error => error.status === 409
  );
});

test('password reset emails a single-use token, changes the password, and revokes existing sessions', async t => {
  let resetUrl = '';
  const { auth, database } = await setup(t, {
    sendResetEmail: async (recipient, url) => {
      assert.equal(recipient, 'reset@example.test');
      resetUrl = url;
    }
  });
  const account = await auth.signup({ email: 'reset@example.test', password: 'Original-Aegis-Password-2030!' });
  await auth.forgotPassword('reset@example.test', 'https://aegis.example.test');
  const token = new URL(resetUrl).searchParams.get('token');
  assert.ok(token);
  assert.doesNotMatch(JSON.stringify((await database.query('SELECT token_hash FROM password_resets')).rows), new RegExp(token));

  await auth.resetPassword({ token, password: 'Replacement-Aegis-Password-2030!' });
  assert.equal(await auth.principalFromRequest(requestWithToken(account.token)), null);
  await assert.rejects(auth.resetPassword({ token, password: 'Third-Aegis-Password-2030!' }), error => error.status === 400);
  const loggedIn = await auth.login({ email: 'reset@example.test', password: 'Replacement-Aegis-Password-2030!' });
  assert.equal((await auth.principalFromRequest(requestWithToken(loggedIn.token))).email, 'reset@example.test');
});

test('forgot password responses do not disclose whether an account exists', async t => {
  const calls = [];
  const { auth } = await setup(t, { sendResetEmail: async email => calls.push(email) });
  await auth.signup({ email: 'known@example.test', password: 'Strong-Aegis-Password-2030!' });
  await auth.forgotPassword('known@example.test', 'https://aegis.example.test');
  await auth.forgotPassword('unknown@example.test', 'https://aegis.example.test');
  assert.deepEqual(calls, ['known@example.test']);
});

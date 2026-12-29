import { randomBytes, randomUUID, createHash } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { isUniqueViolation } from './database.mjs';
import { plans } from './plans.config.mjs';

const sessionLifetimeMs = 30 * 24 * 60 * 60_000;
const resetLifetimeMs = 30 * 60_000;
const bcryptCost = 12;
const dummyPasswordHash = await bcrypt.hash(randomBytes(32).toString('hex'), bcryptCost);

function hashOpaqueToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function normalizeEmail(value) {
  if (typeof value !== 'string') return '';
  const email = value.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : '';
}

function validatePassword(password) {
  if (typeof password !== 'string') throw Object.assign(new Error('Choisissez un mot de passe valide.'), { status: 400 });
  const bytes = Buffer.byteLength(password, 'utf8');
  if (bytes < 12 || bytes > 72) {
    throw Object.assign(new Error('Le mot de passe doit contenir au moins 12 caractères et 72 octets maximum.'), { status: 400 });
  }
}

function cookieValue(request, cookieName) {
  const rawCookies = request.headers.cookie || '';
  for (const segment of rawCookies.split(';')) {
    const [name, ...valueParts] = segment.trim().split('=');
    if (name === cookieName) return valueParts.join('=');
  }
  return '';
}

export class AuthService {
  constructor({ database, sendResetEmail = null, cookieName = 'aegis7_session', secureCookies = false } = {}) {
    if (!database) throw new TypeError('A database is required.');
    this.database = database;
    this.sendResetEmail = sendResetEmail;
    this.cookieName = cookieName;
    this.secureCookies = secureCookies;
  }

  sessionCookie(token, { clear = false } = {}) {
    const attributes = [
      `${this.cookieName}=${clear ? '' : token}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      clear ? 'Max-Age=0' : `Max-Age=${Math.floor(sessionLifetimeMs / 1000)}`
    ];
    if (this.secureCookies) attributes.push('Secure');
    return attributes.join('; ');
  }

  async signup({ email: rawEmail, password, workspaceName = '' }) {
    const email = normalizeEmail(rawEmail);
    if (!email) throw Object.assign(new Error('Saisissez une adresse e-mail valide.'), { status: 400 });
    validatePassword(password);
    if (typeof workspaceName !== 'string' || workspaceName.length > 80) {
      throw Object.assign(new Error('Le nom de l’espace est invalide.'), { status: 400 });
    }

    const userId = randomUUID();
    const workspaceId = randomUUID();
    const now = new Date().toISOString();
    const passwordHash = await bcrypt.hash(password, bcryptCost);
    try {
      await this.database.transaction(async tx => {
        await tx.query(
          'INSERT INTO users (id, email, password_hash, email_verified, created_at) VALUES (?, ?, ?, 0, ?)',
          [userId, email, passwordHash, now]
        );
        await tx.query(
          'INSERT INTO workspaces (id, name, parent_workspace_id, created_at) VALUES (?, ?, NULL, ?)',
          [workspaceId, workspaceName.trim() || `${email.split('@')[0]} — espace`, now]
        );
        await tx.query(
          'INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)',
          [workspaceId, userId, 'owner', now]
        );
        await tx.query(
          'INSERT INTO subscriptions (workspace_id, stripe_customer_id, stripe_subscription_id, plan_id, status, updated_at) VALUES (?, NULL, NULL, ?, ?, ?)',
          [workspaceId, plans.free.id, 'active', now]
        );
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw Object.assign(new Error('Un compte existe déjà pour cette adresse e-mail.'), { status: 409 });
      throw error;
    }
    const token = await this.createSession(userId, workspaceId);
    return { token, user: { id: userId, email }, workspaceId };
  }

  async login({ email: rawEmail, password }) {
    const email = normalizeEmail(rawEmail);
    const userResult = email
      ? await this.database.query('SELECT id, email, password_hash FROM users WHERE email = ?', [email])
      : { rows: [] };
    const user = userResult.rows[0];
    const passwordMatches = await bcrypt.compare(typeof password === 'string' ? password : '', user?.password_hash || dummyPasswordHash);
    if (!user || !passwordMatches) {
      throw Object.assign(new Error('Adresse e-mail ou mot de passe incorrect.'), { status: 401 });
    }
    const membership = await this.database.query(
      'SELECT workspace_id FROM workspace_members WHERE user_id = ? ORDER BY created_at ASC LIMIT 1',
      [user.id]
    );
    if (!membership.rows[0]) throw Object.assign(new Error('Aucun espace de travail n’est associé à ce compte.'), { status: 403 });
    const token = await this.createSession(user.id, membership.rows[0].workspace_id);
    return { token, user: { id: user.id, email: user.email }, workspaceId: membership.rows[0].workspace_id };
  }

  async createSession(userId, workspaceId) {
    const token = randomBytes(32).toString('base64url');
    const now = new Date();
    await this.database.query(
      'INSERT INTO sessions (id, user_id, workspace_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [
        randomUUID(),
        userId,
        workspaceId,
        hashOpaqueToken(token),
        new Date(now.getTime() + sessionLifetimeMs).toISOString(),
        now.toISOString()
      ]
    );
    return token;
  }

  async principalFromRequest(request) {
    const token = cookieValue(request, this.cookieName);
    if (!token) return null;
    const now = new Date().toISOString();
    const sessionResult = await this.database.query(
      `SELECT s.id AS session_id, u.id AS user_id, u.email, s.workspace_id,
              w.parent_workspace_id, m.role, sub.plan_id, sub.status
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       JOIN workspace_members m ON m.user_id = u.id AND m.workspace_id = s.workspace_id
       JOIN workspaces w ON w.id = s.workspace_id
       LEFT JOIN subscriptions sub ON sub.workspace_id = COALESCE(w.parent_workspace_id, w.id)
       WHERE s.token_hash = ? AND s.expires_at > ?`,
      [hashOpaqueToken(token), now]
    );
    const session = sessionResult.rows[0];
    if (!session) return null;

    const requestedWorkspace = request.headers['x-workspace-id'];
    let workspace = session;
    if (requestedWorkspace && requestedWorkspace !== session.workspace_id) {
      const membershipResult = await this.database.query(
        `SELECT m.workspace_id, m.role, w.parent_workspace_id,
                sub.plan_id, sub.status
         FROM workspace_members m
         JOIN workspaces w ON w.id = m.workspace_id
         LEFT JOIN subscriptions sub ON sub.workspace_id = COALESCE(w.parent_workspace_id, w.id)
         WHERE m.user_id = ? AND m.workspace_id = ?`,
        [session.user_id, requestedWorkspace]
      );
      workspace = membershipResult.rows[0];
      if (!workspace) throw Object.assign(new Error('Accès à cet espace refusé.'), { status: 403 });
    }
    const activePlan = ['active', 'trialing'].includes(workspace.status) && plans[workspace.plan_id]
      ? workspace.plan_id
      : plans.free.id;
    return {
      id: session.user_id,
      email: session.email,
      sessionId: session.session_id,
      workspaceId: workspace.workspace_id,
      billingWorkspaceId: workspace.parent_workspace_id || workspace.workspace_id,
      role: workspace.role,
      plan: activePlan
    };
  }

  async selectWorkspace(request, workspaceId) {
    const token = cookieValue(request, this.cookieName);
    if (!token || typeof workspaceId !== 'string') throw Object.assign(new Error('Session invalide.'), { status: 401 });
    const tokenHash = hashOpaqueToken(token);
    const sessionResult = await this.database.query(
      'SELECT id, user_id FROM sessions WHERE token_hash = ? AND expires_at > ?',
      [tokenHash, new Date().toISOString()]
    );
    const session = sessionResult.rows[0];
    if (!session) throw Object.assign(new Error('Session invalide.'), { status: 401 });
    const membership = await this.database.query(
      'SELECT 1 FROM workspace_members WHERE user_id = ? AND workspace_id = ?',
      [session.user_id, workspaceId]
    );
    if (!membership.rows[0]) throw Object.assign(new Error('Accès à cet espace refusé.'), { status: 403 });
    await this.database.query('UPDATE sessions SET workspace_id = ? WHERE id = ?', [workspaceId, session.id]);
  }

  async logout(request) {
    const token = cookieValue(request, this.cookieName);
    if (!token) return;
    await this.database.query('DELETE FROM sessions WHERE token_hash = ?', [hashOpaqueToken(token)]);
  }

  async forgotPassword(rawEmail, publicAppUrl) {
    const email = normalizeEmail(rawEmail);
    if (!email || !this.sendResetEmail) return;
    const result = await this.database.query('SELECT id, email FROM users WHERE email = ?', [email]);
    const user = result.rows[0];
    if (!user) return;
    const token = randomBytes(32).toString('base64url');
    const resetId = randomUUID();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + resetLifetimeMs).toISOString();
    await this.database.transaction(async tx => {
      await tx.query('DELETE FROM password_resets WHERE user_id = ? AND used_at IS NULL', [user.id]);
      await tx.query(
        'INSERT INTO password_resets (id, user_id, token_hash, expires_at, used_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)',
        [resetId, user.id, hashOpaqueToken(token), expiresAt, now.toISOString()]
      );
    });
    const resetUrl = new URL('/reset-password', publicAppUrl);
    resetUrl.searchParams.set('token', token);
    try {
      await this.sendResetEmail(user.email, resetUrl.toString());
    } catch (error) {
      await this.database.query('DELETE FROM password_resets WHERE id = ?', [resetId]);
      console.error('Password reset email delivery failed.', { type: error?.name || 'Error' });
    }
  }

  async resetPassword({ token, password }) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 200) {
      throw Object.assign(new Error('Le lien de réinitialisation est invalide ou expiré.'), { status: 400 });
    }
    validatePassword(password);
    const passwordHash = await bcrypt.hash(password, bcryptCost);
    const now = new Date().toISOString();
    await this.database.transaction(async tx => {
      const reset = await tx.query(
        'UPDATE password_resets SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING user_id',
        [now, hashOpaqueToken(token), now]
      );
      const userId = reset.rows[0]?.user_id;
      if (!userId) throw Object.assign(new Error('Le lien de réinitialisation est invalide ou expiré.'), { status: 400 });
      await tx.query('UPDATE users SET password_hash = ? WHERE id = ?', [passwordHash, userId]);
      await tx.query('DELETE FROM sessions WHERE user_id = ?', [userId]);
    });
  }
}

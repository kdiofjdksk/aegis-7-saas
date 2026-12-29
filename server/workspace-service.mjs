import { randomUUID } from 'node:crypto';
import { isUniqueViolation } from './database.mjs';
import { plans } from './plans.config.mjs';

function httpError(message, status) {
  return Object.assign(new Error(message), { status });
}

export class WorkspaceService {
  constructor({ database } = {}) {
    if (!database) throw new TypeError('A database is required.');
    this.database = database;
  }

  async list(principal) {
    const result = await this.database.query(
      `SELECT w.id, w.name, w.parent_workspace_id, m.role
       FROM workspace_members m
       JOIN workspaces w ON w.id = m.workspace_id
       WHERE m.user_id = ?
       ORDER BY w.created_at ASC`,
      [principal.id]
    );
    return result.rows.map(workspace => ({ ...workspace, selected: workspace.id === principal.workspaceId }));
  }

  async create(principal, name) {
    if (principal.plan !== 'agence') throw httpError('La création de plusieurs espaces est réservée au plan Scale.', 403);
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 80) {
      throw httpError('Le nom de l’espace est invalide.', 400);
    }
    const owner = await this.database.query(
      'SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?',
      [principal.billingWorkspaceId, principal.id]
    );
    if (!['owner', 'admin'].includes(owner.rows[0]?.role)) throw httpError('Vous devez être administrateur de l’espace de facturation.', 403);
    const id = randomUUID();
    const now = new Date().toISOString();
    await this.database.transaction(async tx => {
      await tx.query(
        'INSERT INTO workspaces (id, name, parent_workspace_id, created_at) VALUES (?, ?, ?, ?)',
        [id, name.trim(), principal.billingWorkspaceId, now]
      );
      await tx.query(
        'INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)',
        [id, principal.id, 'owner', now]
      );
    });
    return { id, name: name.trim(), parent_workspace_id: principal.billingWorkspaceId, role: 'owner' };
  }

  async addMember(principal, workspaceId, email) {
    if (principal.plan !== 'agence') throw httpError('L’ajout de membres est réservé au plan Scale.', 403);
    if (typeof email !== 'string' || email.length > 254) throw httpError('Adresse e-mail invalide.', 400);
    const admin = await this.database.query(
      `SELECT m.role, w.parent_workspace_id
       FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
       WHERE m.user_id = ? AND m.workspace_id = ?`,
      [principal.id, principal.billingWorkspaceId]
    );
    if (!['owner', 'admin'].includes(admin.rows[0]?.role)) throw httpError('Accès réservé à un administrateur du workspace Scale.', 403);
    const workspace = await this.database.query(
      'SELECT id FROM workspaces WHERE id = ? AND (id = ? OR parent_workspace_id = ?)',
      [workspaceId, principal.billingWorkspaceId, principal.billingWorkspaceId]
    );
    if (!workspace.rows[0]) throw httpError('Accès à cet espace refusé.', 403);
    const user = await this.database.query('SELECT id FROM users WHERE email = ?', [email.trim().toLowerCase()]);
    if (!user.rows[0]) throw httpError('Ce compte n’existe pas encore. La personne doit d’abord créer un compte.', 404);
    try {
      await this.database.transaction(async tx => {
        if (this.database.kind === 'postgres') {
          await tx.query('SELECT id FROM workspaces WHERE id = ? FOR UPDATE', [principal.billingWorkspaceId]);
        }
        const memberCount = await tx.query(
          `SELECT COUNT(DISTINCT m.user_id) AS count
           FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
           WHERE w.id = ? OR w.parent_workspace_id = ?`,
          [principal.billingWorkspaceId, principal.billingWorkspaceId]
        );
        if (Number(memberCount.rows[0]?.count || 0) >= plans.agence.members) {
          throw httpError('La limite de cinq membres de l’espace Scale est atteinte.', 409);
        }
        await tx.query(
          'INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)',
          [workspaceId, user.rows[0].id, 'member', new Date().toISOString()]
        );
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw httpError('Ce membre appartient déjà à cet espace.', 409);
      throw error;
    }
    return { workspaceId, userId: user.rows[0].id, role: 'member' };
  }
}

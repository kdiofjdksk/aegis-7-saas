import assert from 'node:assert/strict';
import test from 'node:test';
import { Database } from './database.mjs';
import { WorkspaceService } from './workspace-service.mjs';

test('Agence workspaces are isolated and enforce a five-member ceiling', async t => {
  const database = await Database.open({ sqlitePath: ':memory:', nodeEnv: 'test' });
  t.after(() => database.close());
  const now = new Date().toISOString();
  const users = Array.from({ length: 6 }, (_, index) => ({
    id: `user-${index + 1}`,
    email: `member${index + 1}@example.test`
  }));
  const workspaceId = 'agency-root';
  await database.transaction(async tx => {
    for (const user of users) {
      await tx.query(
        'INSERT INTO users (id, email, password_hash, email_verified, created_at) VALUES (?, ?, ?, 0, ?)',
        [user.id, user.email, 'test-hash', now]
      );
    }
    await tx.query(
      'INSERT INTO workspaces (id, name, parent_workspace_id, created_at) VALUES (?, ?, NULL, ?)',
      [workspaceId, 'Agency', now]
    );
    await tx.query(
      'INSERT INTO subscriptions (workspace_id, plan_id, status, updated_at) VALUES (?, ?, ?, ?)',
      [workspaceId, 'agence', 'active', now]
    );
    await tx.query(
      'INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)',
      [workspaceId, users[0].id, 'owner', now]
    );
  });
  const service = new WorkspaceService({ database });
  const principal = {
    id: users[0].id,
    role: 'owner',
    plan: 'agence',
    workspaceId,
    billingWorkspaceId: workspaceId
  };
  const child = await service.create(principal, 'Client boutique');
  const memberResults = await Promise.allSettled(users.slice(1).map((user, index) =>
    service.addMember(principal, index % 2 ? child.id : workspaceId, user.email)
  ));
  assert.equal(memberResults.filter(result => result.status === 'fulfilled').length, 4);
  const rejected = memberResults.filter(result => result.status === 'rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.status, 409);
  const workspaces = await service.list(principal);
  assert.equal(workspaces.length, 2);
  assert.equal(workspaces.filter(workspace => workspace.selected).length, 1);
});

test('non-Agence plans cannot create additional workspaces', async t => {
  const database = await Database.open({ sqlitePath: ':memory:', nodeEnv: 'test' });
  t.after(() => database.close());
  const service = new WorkspaceService({ database });
  await assert.rejects(
    service.create({ plan: 'pro' }, 'Restricted client'),
    error => error.status === 403
  );
});

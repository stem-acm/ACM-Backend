import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import bcrypt from 'bcrypt';
import { asc, eq, gt, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import express from 'express';

// Same setup as checkinVerify.test.ts: the services use the shared `db`, whose queries go to
// an in-memory PostgreSQL (PGlite) that runs the real migrations.
const migrationsFolder = fileURLToPath(new URL('../src/db/migrations', import.meta.url));
const originalDirectory = process.cwd();
process.chdir(tmpdir());
process.env.DATABASE_URL = 'postgres://test:test@localhost:5432/test';
process.env.JWT_SECRET = 'test-secret';
process.env.QR_SECRET = 'test-secret';
delete process.env.MAX_REQUEST_LIMIT;
const { db } = await import('../src/db/drizzle');
const schema = await import('../src/db/schema');
const { deleteMember } = await import('../src/services/memberService');
const { generateToken } = await import('../src/utils/jwtUtils');
const { default: authRoutes } = await import('../src/routes/authRoutes');
const { default: settingsRoutes } = await import('../src/routes/settingsRoutes');
process.chdir(originalDirectory);

type RoleName = 'admin' | 'volunteer';
const { auditLogs, members, users } = schema;

const testDb = drizzle(new PGlite(), { schema });
await migrate(testDb, { migrationsFolder });
for (const method of ['select', 'selectDistinct', 'insert', 'update', 'delete', 'transaction']) {
  const target = testDb as unknown as Record<string, (...args: unknown[]) => unknown>;
  mock.method(db, method as 'select', (...args: unknown[]) => target[method](...args));
}

const PASSWORD = 'Password123';
const passwordHash = await bcrypt.hash(PASSWORD, 4);

async function newUser(username: string, role: RoleName) {
  const [row] = await testDb
    .insert(users)
    .values({ username, email: `${username}@test.local`, password: passwordHash, role })
    .returning();
  return {
    id: row.id,
    username,
    actor: { id: row.id, username: row.username, role },
    token: generateToken({ id: row.id, username: row.username, email: row.email }),
  };
}

const admin = await newUser('boss', 'admin');
const rebecca = await newUser('rebecca', 'volunteer');
const soa = await newUser('soa', 'volunteer');

const [tata] = await testDb
  .insert(members)
  .values({ firstName: 'Rebecca', lastName: 'Tata', profileImage: 'members/3f1c2a.jpg' })
  .returning();
const [hery] = await testDb.insert(members).values({ firstName: 'Hery' }).returning();

async function withServer(run: (baseUrl: string) => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  app.use('/api/settings', settingsRoutes);
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function call(url: string, token: string | null, method = 'GET', body?: unknown) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = response.headers.get('content-type')?.includes('application/json');
  return { status: response.status, body: json ? await response.json() : null };
}

/** `PUT /api/settings/users/:id` as the admin. */
function putUser(api: string, id: number, body: unknown) {
  return call(`${api}/settings/users/${id}`, admin.token, 'PUT', body);
}

async function storedMemberId(id: number) {
  const [row] = await testDb.select().from(users).where(eq(users.id, id));
  return row.memberId;
}

async function setLink(id: number, memberId: number | null) {
  await testDb.update(users).set({ memberId }).where(eq(users.id, id));
}

async function clearLinks() {
  await testDb.update(users).set({ memberId: null });
}

async function lastLogId(): Promise<number> {
  const [row] = await testDb
    .select({ max: sql<number>`coalesce(max(${auditLogs.id}), 0)` })
    .from(auditLogs);
  return Number(row.max);
}

async function logsSince(fromId: number) {
  return testDb.select().from(auditLogs).where(gt(auditLogs.id, fromId)).orderBy(asc(auditLogs.id));
}

const TATA = {
  registrationNumber: tata.registrationNumber,
  firstName: 'Rebecca',
  lastName: 'Tata',
  photoUrl: '/uploads/members/3f1c2a.jpg',
};
const HERY = {
  registrationNumber: hery.registrationNumber,
  firstName: 'Hery',
  lastName: null,
  photoUrl: null,
};

test('GET /api/settings/users: each row has its linked member, or null', async () => {
  await clearLinks();
  await setLink(rebecca.id, tata.registrationNumber);
  await withServer(async (api) => {
    const response = await call(`${api}/settings/users`, admin.token);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.data, [
      {
        id: admin.id,
        username: 'boss',
        email: 'boss@test.local',
        role: 'admin',
        active: true,
        member: null,
      },
      {
        id: rebecca.id,
        username: 'rebecca',
        email: 'rebecca@test.local',
        role: 'volunteer',
        active: true,
        member: TATA,
      },
      {
        id: soa.id,
        username: 'soa',
        email: 'soa@test.local',
        role: 'volunteer',
        active: true,
        member: null,
      },
    ]);
  });
});

test('PUT /api/settings/users/:id sets, changes and removes the link, with a log each time', async () => {
  await clearLinks();
  await withServer(async (api) => {
    const body = { role: 'volunteer', active: true };
    const steps = [
      { memberId: tata.registrationNumber, member: TATA, before: null },
      { memberId: hery.registrationNumber, member: HERY, before: tata.registrationNumber },
      { memberId: null, member: null, before: hery.registrationNumber },
    ];
    for (const step of steps) {
      const from = await lastLogId();
      const response = await putUser(api, rebecca.id, { ...body, memberId: step.memberId });
      assert.equal(response.status, 200);
      assert.equal(response.body.message, 'User access updated');
      assert.deepEqual(response.body.data, {
        id: rebecca.id,
        username: 'rebecca',
        email: 'rebecca@test.local',
        role: 'volunteer',
        active: true,
        member: step.member,
      });
      assert.equal(await storedMemberId(rebecca.id), step.memberId);

      // A request that changes only the link writes one log, with the member before and after.
      const logs = await logsSince(from);
      assert.equal(logs.length, 1);
      const [log] = logs;
      assert.equal(log.type, 'user.member_link_changed');
      assert.equal(log.actorId, admin.id);
      assert.equal(log.actorUsername, 'boss');
      assert.equal(log.entity, 'users');
      assert.equal(log.entityId, String(rebecca.id));
      assert.equal(log.entityLabel, 'rebecca');
      assert.deepEqual(log.changes, { memberId: { before: step.before, after: step.memberId } });
    }
  });
});

test('PUT /api/settings/users/:id: a role change and a link change write one log each', async () => {
  await clearLinks();
  const from = await lastLogId();
  try {
    await withServer(async (api) => {
      const response = await putUser(api, rebecca.id, {
        role: 'intern',
        active: true,
        memberId: tata.registrationNumber,
      });
      assert.equal(response.status, 200);
      assert.equal(response.body.data.role, 'intern');
      assert.deepEqual(response.body.data.member, TATA);
    });
    const logs = await logsSince(from);
    assert.deepEqual(
      logs.map((log) => [log.type, log.changes]),
      [
        ['user.role_changed', { role: { before: 'volunteer', after: 'intern' } }],
        [
          'user.member_link_changed',
          { memberId: { before: null, after: tata.registrationNumber } },
        ],
      ]
    );
  } finally {
    await testDb.update(users).set({ role: 'volunteer' }).where(eq(users.id, rebecca.id));
  }
});

test('PUT /api/settings/users/:id without memberId does not change the link', async () => {
  await clearLinks();
  await setLink(rebecca.id, tata.registrationNumber);
  const from = await lastLogId();
  await withServer(async (api) => {
    const response = await putUser(api, rebecca.id, { role: 'volunteer', active: true });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.data.member, TATA);
  });
  assert.equal(await storedMemberId(rebecca.id), tata.registrationNumber);
  // Nothing changed: no log, as before the link.
  assert.deepEqual(await logsSince(from), []);
});

test('PUT /api/settings/users/:id with the same member changes nothing and writes no log', async () => {
  await clearLinks();
  await setLink(rebecca.id, tata.registrationNumber);
  const from = await lastLogId();
  await withServer(async (api) => {
    const response = await putUser(api, rebecca.id, {
      role: 'volunteer',
      active: true,
      memberId: tata.registrationNumber,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.data.member, TATA);
  });
  assert.deepEqual(await logsSince(from), []);
});

test('PUT /api/settings/users/:id: an unknown member answers 404 and changes nothing', async () => {
  await clearLinks();
  await setLink(rebecca.id, tata.registrationNumber);
  const from = await lastLogId();
  await withServer(async (api) => {
    const response = await putUser(api, rebecca.id, {
      role: 'intern',
      active: true,
      memberId: 999999,
    });
    assert.equal(response.status, 404);
    assert.deepEqual(response.body, { success: false, message: 'Member not found', data: null });
  });
  const [row] = await testDb.select().from(users).where(eq(users.id, rebecca.id));
  assert.equal(row.memberId, tata.registrationNumber);
  assert.equal(row.role, 'volunteer');
  assert.deepEqual(await logsSince(from), []);
});

test('PUT /api/settings/users/:id: a member linked to another account answers 409', async () => {
  await clearLinks();
  await setLink(soa.id, tata.registrationNumber);
  const from = await lastLogId();
  await withServer(async (api) => {
    const response = await putUser(api, rebecca.id, {
      role: 'volunteer',
      active: true,
      memberId: tata.registrationNumber,
    });
    assert.equal(response.status, 409);
    assert.deepEqual(response.body, {
      success: false,
      message: 'Member already linked to another account',
      data: null,
    });
  });
  assert.equal(await storedMemberId(rebecca.id), null);
  assert.equal(await storedMemberId(soa.id), tata.registrationNumber);
  assert.deepEqual(await logsSince(from), []);
});

test('PUT /api/settings/users/:id: the present errors keep their status and message', async () => {
  await clearLinks();
  await withServer(async (api) => {
    for (const memberId of ['12', 0, -1, 1.5]) {
      const invalid = await putUser(api, rebecca.id, { role: 'volunteer', active: true, memberId });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.body.message, 'Invalid user update');
    }
    const unknown = await putUser(api, 999999, {
      role: 'volunteer',
      active: true,
      memberId: tata.registrationNumber,
    });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.message, 'User not found');
    const own = await putUser(api, admin.id, {
      role: 'volunteer',
      active: true,
      memberId: tata.registrationNumber,
    });
    assert.equal(own.status, 400);
    assert.equal(own.body.message, 'You cannot remove your own admin access');
    assert.equal(
      (await call(`${api}/settings/users/${rebecca.id}`, rebecca.token, 'PUT', {})).status,
      403
    );
  });
  assert.equal(await storedMemberId(admin.id), null);
});

test('the database refuses a second account for one member', async () => {
  await clearLinks();
  await setLink(rebecca.id, tata.registrationNumber);
  await assert.rejects(setLink(soa.id, tata.registrationNumber));
  assert.equal(await storedMemberId(soa.id), null);
});

test('login and token answers carry memberId, or null', async () => {
  await clearLinks();
  await setLink(rebecca.id, tata.registrationNumber);
  await withServer(async (api) => {
    const linked = await call(`${api}/auth/login`, null, 'POST', {
      username: 'rebecca',
      password: PASSWORD,
    });
    assert.equal(linked.status, 200);
    assert.equal(linked.body.data.user.memberId, tata.registrationNumber);
    const token = await call(`${api}/auth/token`, linked.body.data.token);
    assert.equal(token.status, 200);
    assert.equal(token.body.data.memberId, tata.registrationNumber);

    const unlinked = await call(`${api}/auth/login`, null, 'POST', {
      username: 'soa',
      password: PASSWORD,
    });
    assert.equal(unlinked.status, 200);
    assert.equal(unlinked.body.data.user.memberId, null);
    assert.equal((await call(`${api}/auth/token`, soa.token)).body.data.memberId, null);
  });
});

// Last: it deletes a member.
test('deleting a linked member removes the link and keeps the account', async () => {
  await clearLinks();
  const [gone] = await testDb.insert(members).values({ firstName: 'Zo' }).returning();
  await setLink(soa.id, gone.registrationNumber);
  await deleteMember(gone.registrationNumber, admin.actor);
  const [row] = await testDb.select().from(users).where(eq(users.id, soa.id));
  assert.equal(row.memberId, null);
  assert.equal(row.username, 'soa');
  assert.equal(row.active, true);
  await withServer(async (api) => {
    const response = await call(`${api}/settings/users`, admin.token);
    const listed = response.body.data.find((user: { id: number }) => user.id === soa.id);
    assert.equal(listed.member, null);
  });
});

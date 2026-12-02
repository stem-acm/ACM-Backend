import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { after, before, mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import express from 'express';

// Same setup as uploadRoutes.test.ts: the service reads the shared `db`, whose queries go to
// an in-memory PostgreSQL (PGlite) that runs the real migrations.
const migrationsFolder = fileURLToPath(new URL('../src/db/migrations', import.meta.url));
const originalDirectory = process.cwd();
process.chdir(tmpdir());
process.env.DATABASE_URL = 'postgres://test:test@localhost:5432/test';
process.env.JWT_SECRET = 'test-secret';
process.env.QR_SECRET = 'test-secret';
const { db } = await import('../src/db/drizzle');
const schema = await import('../src/db/schema');
const { memberQuerySchema } = await import('../src/schemas/memberSchema');
const { getMembers } = await import('../src/services/memberService');
const { defaultPermissions } = await import('../src/services/accessService');
const { requirePermission } = await import('../src/middlewares/permissionMiddleware');
const { generateToken } = await import('../src/utils/jwtUtils');
const { default: memberRoutes } = await import('../src/routes/memberRoutes');
process.chdir(originalDirectory);

const { members, rolePolicies, users } = schema;

const testDb = drizzle(new PGlite(), { schema });
await migrate(testDb, { migrationsFolder });
for (const method of ['select', 'selectDistinct', 'insert', 'update', 'delete', 'transaction']) {
  const target = testDb as unknown as Record<string, (...args: unknown[]) => unknown>;
  mock.method(db, method as 'select', (...args: unknown[]) => target[method](...args));
}

const sameTime = new Date('2026-01-01T10:00:00Z');
// Mixed case, a null last name and equal creation times on purpose.
const seed = [
  {
    firstName: 'zoe',
    lastName: 'adams',
    place: 'ENI',
    createdAt: new Date('2026-01-01T09:00:00Z'),
  },
  { firstName: 'Aaron', lastName: null, place: 'ENI', createdAt: sameTime },
  { firstName: 'bob', lastName: 'Baker', place: 'ISPM', createdAt: sameTime },
  { firstName: 'Alice', lastName: 'baker', place: 'ENI', createdAt: sameTime },
  {
    firstName: 'Carl',
    lastName: 'Clark',
    place: 'ISPM',
    createdAt: new Date('2026-01-02T00:00:00Z'),
  },
  { firstName: 'Dina', lastName: 'Dupont', place: null, createdAt: sameTime },
  {
    firstName: 'Eric',
    lastName: 'Evans',
    place: 'ENI',
    createdAt: new Date('2025-12-31T00:00:00Z'),
  },
];
const inserted = await testDb
  .insert(members)
  .values(
    seed.map((row) => ({
      firstName: row.firstName,
      lastName: row.lastName,
      studyOrWorkPlace: row.place,
      createdAt: row.createdAt,
    }))
  )
  .returning();

function list(query: Record<string, string>) {
  return getMembers(memberQuerySchema.parse(query));
}

/** Same rule as memberName() and the newest tie-break in ACM-Frontend table-sort.ts. */
function expectedNameOrder(direction: 'asc' | 'desc') {
  const name = (m: (typeof inserted)[number]) =>
    `${m.lastName ?? ''} ${m.firstName}`.trim().toLowerCase();
  return [...inserted]
    .sort((a, b) => {
      const comparison = name(a) < name(b) ? -1 : name(a) > name(b) ? 1 : 0;
      return (
        (direction === 'asc' ? comparison : -comparison) ||
        b.createdAt.getTime() - a.createdAt.getTime() ||
        b.registrationNumber - a.registrationNumber
      );
    })
    .map((m) => m.registrationNumber);
}

// --- schema ------------------------------------------------------------------------------

test('the query schema accepts the new sort keys and keeps the defaults', () => {
  assert.equal(memberQuerySchema.parse({ sortBy: 'name' }).sortBy, 'name');
  assert.equal(memberQuerySchema.parse({ sortBy: 'createdAt' }).sortBy, 'createdAt');
  const defaults = memberQuerySchema.parse({});
  assert.equal(defaults.sortBy, 'id');
  assert.equal(defaults.order, 'asc');
});

test('the query schema rejects an unknown sort key and caps the limit at 100', () => {
  assert.equal(memberQuerySchema.safeParse({ sortBy: 'phoneNumber' }).success, false);
  assert.equal(memberQuerySchema.parse({ limit: '500' }).limit, 100);
  assert.equal(memberQuerySchema.parse({ limit: '20' }).limit, 20);
});

// --- sorting -----------------------------------------------------------------------------

test('sortBy=name ascending uses the displayed name, case-insensitive, null last name first', async () => {
  const result = await list({ sortBy: 'name', order: 'asc', limit: '100' });
  const ids = result.data.map((m) => m.registrationNumber);
  assert.deepEqual(ids, expectedNameOrder('asc'));
  // The member without a last name sorts on the first name only: "aaron" comes first.
  assert.equal(result.data[0].firstName, 'Aaron');
  // "baker alice" before "Baker bob" whatever the case.
  const bakers = result.data.filter((m) => m.lastName?.toLowerCase() === 'baker');
  assert.deepEqual(
    bakers.map((m) => m.firstName),
    ['Alice', 'bob']
  );
});

test('sortBy=name descending reverses the names', async () => {
  const result = await list({ sortBy: 'name', order: 'desc', limit: '100' });
  assert.deepEqual(
    result.data.map((m) => m.registrationNumber),
    expectedNameOrder('desc')
  );
  assert.equal(result.data[0].lastName, 'Evans');
});

test('sortBy=createdAt breaks equal timestamps by registration number', async () => {
  const desc = await list({ sortBy: 'createdAt', order: 'desc', limit: '100' });
  const expectedDesc = [...inserted]
    .sort(
      (a, b) =>
        b.createdAt.getTime() - a.createdAt.getTime() || b.registrationNumber - a.registrationNumber
    )
    .map((m) => m.registrationNumber);
  assert.deepEqual(
    desc.data.map((m) => m.registrationNumber),
    expectedDesc
  );

  const asc = await list({ sortBy: 'createdAt', order: 'asc', limit: '100' });
  assert.deepEqual(
    asc.data.map((m) => m.registrationNumber),
    [...expectedDesc].reverse()
  );
});

test('two offset pages have no duplicate and no missing member', async () => {
  for (const sortBy of ['name', 'createdAt', 'id', 'firstName', 'lastName', 'joinDate']) {
    for (const order of ['asc', 'desc']) {
      const first = await list({ sortBy, order, offset: '0', limit: '4' });
      const second = await list({ sortBy, order, offset: '4', limit: '4' });
      const ids = [...first.data, ...second.data].map((m) => m.registrationNumber);
      assert.equal(new Set(ids).size, inserted.length, `${sortBy} ${order}`);
      assert.deepEqual(
        [...ids].sort((a, b) => a - b),
        inserted.map((m) => m.registrationNumber).sort((a, b) => a - b),
        `${sortBy} ${order}`
      );
      assert.equal(first.pagination.hasMore, true);
      assert.equal(second.pagination.hasMore, false);
    }
  }
});

test('total and hasMore follow search and studyPlaces', async () => {
  const eni = await list({ studyPlaces: 'ENI', limit: '2' });
  assert.equal(eni.pagination.total, 4);
  assert.equal(eni.pagination.hasMore, true);
  assert.equal(eni.data.length, 2);

  const bakerAtEni = await list({ search: 'BAK', studyPlaces: 'ENI,Other', limit: '2' });
  assert.equal(bakerAtEni.pagination.total, 1);
  assert.equal(bakerAtEni.pagination.hasMore, false);
  assert.deepEqual(
    bakerAtEni.data.map((m) => m.firstName),
    ['Alice']
  );

  const lastPage = await list({ studyPlaces: 'ENI', offset: '2', limit: '2' });
  assert.equal(lastPage.pagination.total, 4);
  assert.equal(lastPage.pagination.hasMore, false);
  assert.equal(lastPage.data.length, 2);
});

// --- multi-word search (stem-acm/ACM-Backend#79) ------------------------------------------

async function searchNames(search: string) {
  const result = await list({ search, limit: '100' });
  return result.data.map((m) => `${m.firstName} ${m.lastName ?? ''}`.trim());
}

test('a full name matches the first name and the last name in any order and case', async () => {
  assert.deepEqual(await searchNames('Carl Clark'), ['Carl Clark']);
  assert.deepEqual(await searchNames('clark CARL'), ['Carl Clark']);
  assert.deepEqual(await searchNames('  car   cla  '), ['Carl Clark']);
  // A repeated word is the same condition twice.
  assert.deepEqual(await searchNames('Carl Carl Clark'), ['Carl Clark']);
});

test('every word must match: a word found in no field gives no result', async () => {
  assert.deepEqual(await searchNames('Carl Dupont'), []);
});

test('a word can match the registration number', async () => {
  const carl = inserted.find((m) => m.firstName === 'Carl');
  assert.ok(carl);
  assert.deepEqual(await searchNames(`Carl ${carl.registrationNumber}`), ['Carl Clark']);
});

test('LIKE wildcards in the search match as plain characters', async () => {
  assert.deepEqual(await searchNames('%'), []);
  assert.deepEqual(await searchNames('_'), []);
});

test('a blank search returns every member', async () => {
  const result = await list({ search: '   ', limit: '100' });
  assert.equal(result.pagination.total, inserted.length);
});

// --- requirePermission with the policy attached by authMiddleware -------------------------

async function runPermission(feature: Parameters<typeof requirePermission>[0], req: object) {
  let status = 0;
  let passed = false;
  const res = {
    status(code: number) {
      status = code;
      return this;
    },
    json() {
      return this;
    },
  };
  await requirePermission(feature)(req as never, res as never, () => {
    passed = true;
  });
  return { status, passed };
}

test('requirePermission uses req.policy and still denies a feature it does not grant', async () => {
  const user = { id: 1, username: 'x', email: 'x@test.local', role: 'admin' as const };
  // The stored admin policy grants members.view; the attached policy does not, and wins.
  const denied = await runPermission('members.view', {
    user,
    policy: {
      role: 'admin',
      active: true,
      permissions: { ...defaultPermissions('admin'), 'members.view': false },
    },
  });
  assert.deepEqual(denied, { status: 403, passed: false });

  const inactive = await runPermission('members.view', {
    user: { ...user, role: 'intern' },
    policy: { role: 'intern', active: false, permissions: defaultPermissions('admin') },
  });
  assert.deepEqual(inactive, { status: 403, passed: false });

  const granted = await runPermission('members.view', {
    user,
    policy: { role: 'admin', active: true, permissions: defaultPermissions('admin') },
  });
  assert.deepEqual(granted, { status: 0, passed: true });

  // Without req.policy, it reads the policy again.
  const fallback = await runPermission('members.view', { user });
  assert.deepEqual(fallback, { status: 0, passed: true });
});

// --- route: authMiddleware + requirePermission + getMembers --------------------------------

let server: Server;
let baseUrl: string;

before(() => {
  const app = express();
  app.use('/api/members', memberRoutes);
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/members`;
});

after(() => {
  server.close();
});

async function tokenFor(username: string, role: 'admin' | 'intern') {
  const [user] = await testDb
    .insert(users)
    .values({ username, email: `${username}@test.local`, password: 'x', role })
    .returning();
  return generateToken({ id: user.id, username, email: user.email, role });
}

test('GET /api/members sorts by name for an allowed role and returns 403 for a denied one', async () => {
  const adminToken = await tokenFor('member-admin', 'admin');
  const allowed = await fetch(`${baseUrl}?sortBy=name&order=asc&offset=0&limit=3`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(allowed.status, 200);
  const body = (await allowed.json()) as {
    data: { registrationNumber: number }[];
    pagination: { total: number; hasMore: boolean };
  };
  assert.deepEqual(
    body.data.map((m) => m.registrationNumber),
    expectedNameOrder('asc').slice(0, 3)
  );
  assert.equal(body.pagination.total, inserted.length);
  assert.equal(body.pagination.hasMore, true);

  const internPolicy = {
    active: true,
    permissions: { ...defaultPermissions('intern'), 'members.view': false },
  };
  await testDb
    .insert(rolePolicies)
    .values({ role: 'intern', ...internPolicy })
    .onConflictDoUpdate({ target: rolePolicies.role, set: internPolicy });
  const internToken = await tokenFor('member-intern', 'intern');
  const denied = await fetch(`${baseUrl}?sortBy=name`, {
    headers: { Authorization: `Bearer ${internToken}` },
  });
  assert.equal(denied.status, 403);
});

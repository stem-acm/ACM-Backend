import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import bcrypt from 'bcrypt';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import express from 'express';
import jwt from 'jsonwebtoken';

// Same setup as checkinVerify.test.ts: the services use the shared `db`, whose queries go to an
// in-memory PostgreSQL (PGlite) that runs the real migrations.
const migrationsFolder = fileURLToPath(new URL('../src/db/migrations', import.meta.url));
const originalDirectory = process.cwd();
process.chdir(tmpdir());
process.env.DATABASE_URL = 'postgres://test:test@localhost:5432/test';
process.env.JWT_SECRET = 'test-secret';
process.env.QR_SECRET = 'test-secret';
delete process.env.MAX_REQUEST_LIMIT;
const { db } = await import('../src/db/drizzle');
const schema = await import('../src/db/schema');
const { defaultPermissions, FEATURES, getRolePolicy, saveRolePolicy } = await import(
  '../src/services/accessService'
);
const { generateToken } = await import('../src/utils/jwtUtils');
const { lastCheckinSessionReset, nextCheckinSessionReset, isSessionCurrent, sessionResetAt } =
  await import('../src/utils/sessionUtils');
const { default: authRoutes } = await import('../src/routes/authRoutes');
const { default: activityRoutes } = await import('../src/routes/activityRoutes');
const { default: bookLoanRoutes } = await import('../src/routes/bookLoanRoutes');
const { default: checkinRoutes } = await import('../src/routes/checkinRoutes');
const { default: dashboardRoutes } = await import('../src/routes/dashboardRoutes');
const { default: memberRoutes } = await import('../src/routes/memberRoutes');
const { default: settingsRoutes } = await import('../src/routes/settingsRoutes');
const { default: sseRoutes } = await import('../src/routes/sseRoutes');
const { default: volunteerRoutes } = await import('../src/routes/volunteerRoutes');
process.chdir(originalDirectory);

const { rolePolicies, users } = schema;

const testDb = drizzle(new PGlite(), { schema });
await migrate(testDb, { migrationsFolder });
for (const method of ['select', 'selectDistinct', 'insert', 'update', 'delete', 'transaction']) {
  const target = testDb as unknown as Record<string, (...args: unknown[]) => unknown>;
  mock.method(db, method as 'select', (...args: unknown[]) => target[method](...args));
}

const PASSWORD = 'kiosk1234';
const passwordHash = await bcrypt.hash(PASSWORD, 4);

async function newUser(username: string, role: string) {
  const [row] = await testDb
    .insert(users)
    .values({ username, email: `${username}@test.local`, password: passwordHash, role })
    .returning();
  return {
    id: row.id,
    actor: { id: row.id, username: row.username, role } as never,
    token: generateToken({ id: row.id, username: row.username, email: row.email }),
  };
}

/** A valid token of `user` issued at `issuedAt`. */
function tokenIssuedAt(user: { id: number }, username: string, issuedAt: Date) {
  return jwt.sign(
    {
      id: user.id,
      username,
      email: `${username}@test.local`,
      iat: Math.floor(issuedAt.getTime() / 1000),
    },
    'test-secret',
    { expiresIn: '30d' }
  );
}

const admin = await newUser('boss', 'admin');
const volunteer = await newUser('soa', 'volunteer');
const kiosk = await newUser('kiosk', 'checkin');

async function withServer(run: (baseUrl: string) => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  app.use('/api/activities', activityRoutes);
  app.use('/api/book-loans', bookLoanRoutes);
  app.use('/api/checkins', checkinRoutes);
  app.use('/api/dashboard', dashboardRoutes);
  app.use('/api/members', memberRoutes);
  app.use('/api/settings', settingsRoutes);
  app.use('/api/sse', sseRoutes);
  app.use('/api/volunteers', volunteerRoutes);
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

/** Opens a stream and returns its status, then closes it. */
async function streamStatus(url: string, token: string) {
  const controller = new AbortController();
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: controller.signal,
  });
  controller.abort();
  return response.status;
}

const enabled = (permissions: Record<string, boolean>) =>
  Object.entries(permissions)
    .filter(([, on]) => on)
    .map(([feature]) => feature)
    .sort();

// --- Role and permissions -----------------------------------------------------------------

test('the checkin role has exactly checkins.create and activities.view', async () => {
  assert.deepEqual(enabled(defaultPermissions('checkin')), ['activities.view', 'checkins.create']);
  assert.deepEqual(enabled((await getRolePolicy('checkin')).permissions), [
    'activities.view',
    'checkins.create',
  ]);
});

test('a stored checkin policy cannot add permissions, but can deactivate the role', async () => {
  try {
    const all = Object.fromEntries(FEATURES.map((feature) => [feature, true])) as never;
    const saved = await saveRolePolicy('checkin', true, all, admin.actor);
    assert.deepEqual(enabled(saved.permissions), ['activities.view', 'checkins.create']);

    // Old or hand-edited rows are ignored too.
    await testDb
      .update(rolePolicies)
      .set({ permissions: all })
      .where(eq(rolePolicies.role, 'checkin'));
    assert.deepEqual(enabled((await getRolePolicy('checkin')).permissions), [
      'activities.view',
      'checkins.create',
    ]);

    const inactive = await saveRolePolicy('checkin', false, all, admin.actor);
    assert.equal(inactive.active, false);
  } finally {
    await testDb.delete(rolePolicies).where(eq(rolePolicies.role, 'checkin'));
  }
});

test('an admin can create a checkin user and give the role to an existing user', async () => {
  await withServer(async (api) => {
    const created = await call(`${api}/auth/register`, admin.token, 'POST', {
      username: 'kiosk2',
      email: 'kiosk2@test.local',
      password: 'kiosk1234',
      role: 'checkin',
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.data.role, 'checkin');

    const other = await newUser('rova', 'volunteer');
    const updated = await call(`${api}/settings/users/${other.id}`, admin.token, 'PUT', {
      role: 'checkin',
      active: true,
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.data.role, 'checkin');

    const roles = await call(`${api}/settings/roles`, admin.token);
    assert.ok(roles.body.data.some((policy: { role: string }) => policy.role === 'checkin'));
  });
});

test('login and the token check give the role, the permissions and the session end', async () => {
  await withServer(async (api) => {
    const login = await call(`${api}/auth/login`, null, 'POST', {
      username: 'kiosk',
      password: PASSWORD,
    });
    assert.equal(login.status, 200);
    const { token, user } = login.body.data;
    assert.equal(user.role, 'checkin');
    assert.deepEqual(enabled(user.permissions), ['activities.view', 'checkins.create']);
    const reset = nextCheckinSessionReset();
    assert.equal(user.sessionExpiresAt, reset.toISOString());
    // The token itself expires at the reset at the latest.
    const { exp } = jwt.decode(token) as { exp: number };
    assert.ok(exp * 1000 <= reset.getTime());

    const check = await call(`${api}/auth/token`, token);
    assert.equal(check.status, 200);
    assert.equal(check.body.data.role, 'checkin');

    // Other roles have no daily reset.
    const admin = await call(`${api}/auth/login`, null, 'POST', {
      username: 'boss',
      password: PASSWORD,
    });
    assert.equal(admin.body.data.user.sessionExpiresAt, null);
  });
});

// --- API authorization --------------------------------------------------------------------

test('a checkin user can call the requests of the check-in page', async () => {
  await withServer(async (api) => {
    assert.equal((await call(`${api}/activities`, kiosk.token)).status, 200);
    assert.equal((await call(`${api}/checkins/schedule`, kiosk.token)).status, 200);
    // The permission check passes: the empty body is refused by the validation.
    assert.equal((await call(`${api}/checkins`, kiosk.token, 'POST', {})).status, 422);
    assert.equal(await streamStatus(`${api}/sse/activities`, kiosk.token), 200);
    assert.equal(await streamStatus(`${api}/sse/schedule`, kiosk.token), 200);
  });
});

test('a checkin user gets 403 from unrelated endpoints', async () => {
  await withServer(async (api) => {
    const denied: [string, string, unknown?][] = [
      ['GET', '/dashboard'],
      ['GET', '/checkins'],
      ['GET', '/checkins/in-room'],
      ['GET', '/checkins/1'],
      ['DELETE', '/checkins/1'],
      ['POST', '/checkins/verify', { registrationNumber: 1, signature: 'x' }],
      ['GET', '/members'],
      ['POST', '/members', {}],
      ['DELETE', '/members/1'],
      ['GET', '/volunteers'],
      ['GET', '/book-loans'],
      ['POST', '/activities', {}],
      ['DELETE', '/activities/1'],
      ['GET', '/settings/users'],
      ['GET', '/settings/roles'],
      ['GET', '/settings/logs'],
    ];
    for (const [method, path, body] of denied) {
      const response = await call(`${api}${path}`, kiosk.token, method, body);
      assert.equal(response.status, 403, `${method} ${path}`);
    }
    assert.equal(await streamStatus(`${api}/sse/checkins`, kiosk.token), 403);
  });
});

test('a checkin user cannot change its role or grant itself permissions', async () => {
  await withServer(async (api) => {
    const attempts: [string, string, unknown][] = [
      ['PUT', `/settings/users/${kiosk.id}`, { role: 'admin', active: true }],
      ['PUT', '/settings/roles/checkin', { active: true, permissions: { 'members.view': true } }],
      [
        'POST',
        '/auth/register',
        { username: 'evil', email: 'evil@test.local', password: 'evil12345', role: 'admin' },
      ],
      ['PUT', '/auth/profile', { currentPassword: PASSWORD, username: 'renamed' }],
    ];
    for (const [method, path, body] of attempts) {
      const response = await call(`${api}${path}`, kiosk.token, method, body);
      assert.equal(response.status, 403, `${method} ${path}`);
    }
    const [row] = await testDb.select().from(users).where(eq(users.id, kiosk.id));
    assert.equal(row.role, 'checkin');
    assert.equal(row.username, 'kiosk');
    assert.equal((await testDb.select().from(users).where(eq(users.username, 'evil'))).length, 0);
    assert.deepEqual(enabled((await getRolePolicy('checkin')).permissions), [
      'activities.view',
      'checkins.create',
    ]);
  });
});

// --- Daily logout at 12:00 AM UTC+3 -------------------------------------------------------

test('the daily reset is at 12:00 AM UTC+3 (21:00 UTC)', () => {
  const before = new Date('2026-12-06T20:59:59.000Z');
  assert.equal(lastCheckinSessionReset(before).toISOString(), '2026-12-05T21:00:00.000Z');
  assert.equal(nextCheckinSessionReset(before).toISOString(), '2026-12-06T21:00:00.000Z');
  const at = new Date('2026-12-06T21:00:00.000Z');
  assert.equal(lastCheckinSessionReset(at).toISOString(), '2026-12-06T21:00:00.000Z');
  assert.equal(nextCheckinSessionReset(at).toISOString(), '2026-12-07T21:00:00.000Z');
  // Across a month end: 23:30 UTC+3 on 31 December.
  const late = new Date('2026-12-31T20:30:00.000Z');
  assert.equal(nextCheckinSessionReset(late).toISOString(), '2026-12-31T21:00:00.000Z');
  assert.equal(sessionResetAt('admin', late), null);
});

test('a checkin token issued before the last reset is no longer valid', () => {
  const now = new Date('2026-12-06T21:00:01.000Z');
  const beforeReset = Math.floor(new Date('2026-12-06T20:59:00.000Z').getTime() / 1000);
  const afterReset = Math.floor(new Date('2026-12-06T21:00:00.000Z').getTime() / 1000);
  assert.equal(isSessionCurrent('checkin', beforeReset, now), false);
  assert.equal(isSessionCurrent('checkin', afterReset, now), true);
  assert.equal(isSessionCurrent('checkin', undefined, now), false);
  assert.equal(isSessionCurrent('volunteer', beforeReset, now), true);
});

test('the API logs a checkin user out after the reset, but not the other roles', async () => {
  const yesterday = new Date(lastCheckinSessionReset().getTime() - 60 * 1000);
  const oldKiosk = tokenIssuedAt(kiosk, 'kiosk', yesterday);
  const oldVolunteer = tokenIssuedAt(volunteer, 'soa', yesterday);
  await withServer(async (api) => {
    const refused = await call(`${api}/activities`, oldKiosk);
    assert.equal(refused.status, 401);
    assert.equal(refused.body.message, 'Session expired');
    assert.equal((await call(`${api}/auth/token`, oldKiosk)).status, 401);
    assert.equal(await streamStatus(`${api}/sse/activities`, oldKiosk), 401);

    assert.equal((await call(`${api}/activities`, oldVolunteer)).status, 200);
    assert.equal((await call(`${api}/auth/token`, oldVolunteer)).status, 200);
  });
});

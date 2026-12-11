import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { and, desc, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import express from 'express';

// Same setup as memberService.test.ts: the service reads the shared `db`, whose queries go to
// an in-memory PostgreSQL (PGlite) that runs the real migrations.
const migrationsFolder = fileURLToPath(new URL('../src/db/migrations', import.meta.url));
const originalDirectory = process.cwd();
process.chdir(tmpdir());
process.env.DATABASE_URL = 'postgres://test:test@localhost:5432/test';
process.env.JWT_SECRET = 'test-secret';
process.env.QR_SECRET = 'test-secret';
const { db } = await import('../src/db/drizzle');
const schema = await import('../src/db/schema');
const { activityQuerySchema } = await import('../src/schemas/activitySchema');
const { getActivities, updateActivity } = await import('../src/services/activityService');
const { default: activityRoutes } = await import('../src/routes/activityRoutes');
const { default: eventEmitter } = await import('../src/utils/eventEmitter');
const { generateToken } = await import('../src/utils/jwtUtils');
process.chdir(originalDirectory);

const { activities, auditLogs, checkins, members, users } = schema;

const testDb = drizzle(new PGlite(), { schema });
await migrate(testDb, { migrationsFolder });
for (const method of ['select', 'selectDistinct', 'insert', 'update', 'delete', 'transaction']) {
  const target = testDb as unknown as Record<string, (...args: unknown[]) => unknown>;
  mock.method(db, method as 'select', (...args: unknown[]) => target[method](...args));
}

const [user] = await testDb
  .insert(users)
  .values({ username: 'admin', email: 'admin@example.test', password: 'x', role: 'admin' })
  .returning();
const [member] = await testDb.insert(members).values({ firstName: 'Ada' }).returning();
const [busy, quiet, empty] = await testDb
  .insert(activities)
  .values(
    ['Busy', 'Quiet', 'Empty'].map((name) => ({
      name,
      dayOfWeek: 'everyday' as const,
      startTime: '08:00:00',
      endTime: '17:00:00',
      createdBy: user.id,
    }))
  )
  .returning();
await testDb.insert(checkins).values(
  [busy.id, busy.id, busy.id, quiet.id].map((activityId) => ({
    registrationNumber: member.registrationNumber,
    activityId,
  }))
);

function list(query: Record<string, string>) {
  return getActivities(activityQuerySchema.parse(query));
}

test('each activity carries the number of its check-ins, 0 when it has none (#93)', async () => {
  const result = await list({});
  const counts = Object.fromEntries(result.data.map((a) => [a.id, a.checkinCount]));
  assert.deepEqual(counts, { [busy.id]: 3, [quiet.id]: 1, [empty.id]: 0 });
  assert.equal(typeof result.data[0].checkinCount, 'number');
});

test('the count does not change the columns, the search, the sort or the pagination', async () => {
  const result = await list({ sortBy: 'name', order: 'desc', limit: '2' });
  assert.deepEqual(
    result.data.map((a) => a.name),
    ['Quiet', 'Empty']
  );
  assert.equal(result.data[0].dayOfWeek, 'everyday');
  assert.deepEqual(result.pagination, { offset: 0, limit: 2, total: 3, hasMore: true });

  const found = await list({ search: 'bus' });
  assert.deepEqual(
    found.data.map((a) => [a.name, a.checkinCount]),
    [['Busy', 3]]
  );
});

// --- Active status (#92) ------------------------------------------------------------------

const actor = { id: user.id, username: user.username, role: 'admin' };

test('isActive filters the list; without it the list has every activity (#92)', async () => {
  await updateActivity(empty.id, { isActive: false }, actor);
  try {
    const names = async (query: Record<string, string>) =>
      (await list({ ...query, sortBy: 'name' })).data.map((a) => [a.name, a.isActive]);
    assert.deepEqual(await names({ isActive: 'true' }), [
      ['Busy', true],
      ['Quiet', true],
    ]);
    assert.deepEqual(await names({ isActive: 'false' }), [['Empty', false]]);
    assert.deepEqual(await names({}), [
      ['Busy', true],
      ['Empty', false],
      ['Quiet', true],
    ]);
    // The filter also applies to the total and to the check-in page list.
    assert.equal((await list({ isActive: 'true' })).pagination.total, 2);
    assert.deepEqual(
      (await list({ today: 'true', isActive: 'true' })).data.map((a) => a.name).sort(),
      ['Busy', 'Quiet']
    );
  } finally {
    await updateActivity(empty.id, { isActive: true }, actor);
  }
});

test('deactivating keeps the check-ins and writes the change in the audit log (#92)', async () => {
  await updateActivity(busy.id, { isActive: false }, actor);
  try {
    const kept = await testDb.select().from(checkins).where(eq(checkins.activityId, busy.id));
    assert.equal(kept.length, 3);
    const [log] = await testDb
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.type, 'activity.updated'), eq(auditLogs.entityId, busy.id)))
      .orderBy(desc(auditLogs.id))
      .limit(1);
    assert.deepEqual((log.changes as Record<string, unknown>).isActive, {
      before: true,
      after: false,
    });
  } finally {
    await updateActivity(busy.id, { isActive: true }, actor);
  }
});

test('PUT /api/activities/:id toggles isActive and emits activity-updated (#92)', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/activities', activityRoutes);
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const events: { id: number; isActive: boolean }[] = [];
  const onUpdated = (activity: unknown) => events.push(activity as (typeof events)[number]);
  eventEmitter.activityEmitter.onActivityUpdated(onUpdated);
  const token = generateToken({ id: user.id, username: user.username, email: user.email });
  const put = (isActive: unknown) =>
    fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/activities/${quiet.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ isActive }),
    });
  try {
    const off = await put(false);
    assert.equal(off.status, 200);
    assert.equal((await off.json()).data.isActive, false);
    assert.equal((await put('no')).status, 422);
    const on = await put(true);
    assert.equal((await on.json()).data.isActive, true);
    assert.deepEqual(
      events.map((e) => [e.id, e.isActive]),
      [
        [quiet.id, false],
        [quiet.id, true],
      ]
    );
  } finally {
    eventEmitter.activityEmitter.removeActivityUpdatedListener(onUpdated);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

// --- Accepts visitors (#56) --------------------------------------------------------------

test('acceptsVisitors is false for the existing activities and by default (#56)', async () => {
  assert.deepEqual(
    (await list({})).data.map((a) => a.acceptsVisitors),
    [false, false, false]
  );
  const [fresh] = await testDb
    .insert(activities)
    .values({ name: 'Fresh', startTime: '08:00', endTime: '09:00', createdBy: user.id })
    .returning();
  try {
    assert.equal(fresh.acceptsVisitors, false);
  } finally {
    await testDb.delete(activities).where(eq(activities.id, fresh.id));
  }
});

test('PUT saves acceptsVisitors, logs it and emits activity-updated (#56)', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/activities', activityRoutes);
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const events: { id: number; acceptsVisitors: boolean }[] = [];
  const onUpdated = (activity: unknown) => events.push(activity as (typeof events)[number]);
  eventEmitter.activityEmitter.onActivityUpdated(onUpdated);
  const token = generateToken({ id: user.id, username: user.username, email: user.email });
  const put = (acceptsVisitors: unknown) =>
    fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/activities/${quiet.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ acceptsVisitors }),
    });
  try {
    const on = await put(true);
    assert.equal(on.status, 200);
    assert.equal((await on.json()).data.acceptsVisitors, true);
    const [saved] = await testDb.select().from(activities).where(eq(activities.id, quiet.id));
    assert.equal(saved.acceptsVisitors, true);
    const [log] = await testDb
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.type, 'activity.updated'), eq(auditLogs.entityId, quiet.id)))
      .orderBy(desc(auditLogs.id))
      .limit(1);
    assert.deepEqual(log.changes, { acceptsVisitors: { before: false, after: true } });
    assert.equal((await put('yes')).status, 422);
    const off = await put(false);
    assert.equal((await off.json()).data.acceptsVisitors, false);
    assert.deepEqual(
      events.map((e) => [e.id, e.acceptsVisitors]),
      [
        [quiet.id, true],
        [quiet.id, false],
      ]
    );
  } finally {
    eventEmitter.activityEmitter.removeActivityUpdatedListener(onUpdated);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

// --- Filters of the admin list -----------------------------------------------------------

test('isPeriodic, dayOfWeek and period filter the list and its total', async () => {
  // A Monday, at noon UTC: the same date in the time zone of the app.
  const now = new Date('2026-06-15T12:00:00Z');
  const base = { startTime: '08:00:00', endTime: '17:00:00', createdBy: user.id };
  const extra = await testDb
    .insert(activities)
    .values([
      { ...base, name: 'Monday club', isPeriodic: true, dayOfWeek: 'monday' as const },
      { ...base, name: 'Tuesday club', isPeriodic: true, dayOfWeek: 'tuesday' as const },
      {
        ...base,
        name: 'Ongoing camp',
        isPeriodic: false,
        dayOfWeek: null,
        startDate: '2026-06-10',
        endDate: '2026-06-20',
      },
      {
        ...base,
        name: 'Future camp',
        isPeriodic: false,
        dayOfWeek: null,
        startDate: '2026-07-01',
        endDate: '2026-07-02',
      },
      {
        ...base,
        name: 'Past camp',
        isPeriodic: false,
        dayOfWeek: null,
        startDate: '2026-05-01',
        endDate: '2026-05-02',
      },
    ])
    .returning();
  try {
    const names = async (query: Record<string, string>) => {
      const result = await getActivities(
        activityQuerySchema.parse({ ...query, sortBy: 'name' }),
        now
      );
      assert.equal(result.pagination.total, result.data.length);
      return result.data.map((a) => a.name);
    };

    assert.deepEqual(await names({ isPeriodic: 'false' }), [
      'Future camp',
      'Ongoing camp',
      'Past camp',
    ]);
    assert.deepEqual(await names({ isPeriodic: 'true', search: 'club' }), [
      'Monday club',
      'Tuesday club',
    ]);

    // A day gives its activities and those of every day; `everyday` only the latter.
    assert.deepEqual(await names({ dayOfWeek: 'monday' }), [
      'Busy',
      'Empty',
      'Monday club',
      'Quiet',
    ]);
    assert.deepEqual(await names({ dayOfWeek: 'everyday' }), ['Busy', 'Empty', 'Quiet']);

    // An activity without dates is current.
    assert.deepEqual(await names({ period: 'current' }), [
      'Busy',
      'Empty',
      'Monday club',
      'Ongoing camp',
      'Quiet',
      'Tuesday club',
    ]);
    assert.deepEqual(await names({ period: 'upcoming' }), ['Future camp']);
    assert.deepEqual(await names({ period: 'ended' }), ['Past camp']);

    // The filters combine.
    assert.deepEqual(await names({ period: 'current', isPeriodic: 'false' }), ['Ongoing camp']);
  } finally {
    for (const activity of extra) {
      await testDb.delete(activities).where(eq(activities.id, activity.id));
    }
  }
});

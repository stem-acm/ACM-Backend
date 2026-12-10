import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { after, before, mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import express from 'express';

// Same setup as memberListQueues.test.ts: the service reads the shared `db`, whose queries go
// to an in-memory PostgreSQL (PGlite) that runs the real migrations.
const migrationsFolder = fileURLToPath(new URL('../src/db/migrations', import.meta.url));
const originalDirectory = process.cwd();
process.chdir(tmpdir());
process.env.DATABASE_URL = 'postgres://test:test@localhost:5432/test';
process.env.JWT_SECRET = 'test-secret';
process.env.QR_SECRET = 'test-secret';
const { db } = await import('../src/db/drizzle');
const schema = await import('../src/db/schema');
const { activityStatuses, getDashboardStats } = await import('../src/services/dashboardService');
const { getMemberCounts } = await import('../src/services/memberService');
const { memberCountsQuerySchema } = await import('../src/schemas/memberSchema');
const { APP_SETTINGS_ID } = await import('../src/services/appSettingsService');
const { defaultPermissions } = await import('../src/services/accessService');
const { DEFAULT_CHECKIN_SCHEDULE } = await import('../src/schemas/checkinScheduleSchema');
const { generateToken } = await import('../src/utils/jwtUtils');
const { default: dashboardRoutes } = await import('../src/routes/dashboardRoutes');
process.chdir(originalDirectory);

const { activities, appSettings, bookLoans, checkins, members, rolePolicies, users } = schema;

const testDb = drizzle(new PGlite(), { schema });
await migrate(testDb, { migrationsFolder });
for (const method of ['select', 'selectDistinct', 'insert', 'update', 'delete', 'transaction']) {
  const target = testDb as unknown as Record<string, (...args: unknown[]) => unknown>;
  mock.method(db, method as 'select', (...args: unknown[]) => target[method](...args));
}

await testDb
  .insert(appSettings)
  .values({
    id: APP_SETTINGS_ID,
    timezone: 'Indian/Antananarivo',
    checkinSchedule: DEFAULT_CHECKIN_SCHEDULE,
  })
  .onConflictDoNothing();

// Thursday 2026-12-10 at 14:30 in Indian/Antananarivo (UTC+3).
const NOW = new Date('2026-12-10T11:30:00Z');

const [owner] = await testDb
  .insert(users)
  .values({ username: 'owner', email: 'owner@test.local', password: 'x', role: 'admin' })
  .returning();

// The card fields of R3.
const complete = {
  title: 'Mr' as const,
  profileImage: 'photo.jpg',
  lastName: 'Rabe',
  address: 'Lot 1',
  phoneNumber: '0320000000',
  birthDate: '2001-02-03',
  birthPlace: 'Mahajanga',
};
const [toPrint, printed, incomplete, noPhoto] = await testDb
  .insert(members)
  .values([
    { ...complete, firstName: 'Aina' },
    { ...complete, firstName: 'Bako', cardPrintedAt: new Date('2026-11-01T08:00:00Z') },
    { ...complete, firstName: 'Coco', birthPlace: '  ' },
    { ...complete, firstName: 'Dina', profileImage: null },
  ])
  .returning();

const activity = (
  name: string,
  startTime: string,
  endTime: string,
  when: { dayOfWeek?: 'everyday' | 'thursday' | 'friday'; dates?: [string, string] }
) => ({
  name,
  startTime,
  endTime,
  isPeriodic: !when.dates,
  dayOfWeek: when.dates ? null : (when.dayOfWeek ?? null),
  startDate: when.dates?.[0] ?? null,
  endDate: when.dates?.[1] ?? null,
  createdBy: owner.id,
});
const [morning, club, film, evening] = await testDb
  .insert(activities)
  .values([
    activity('Morning reading', '08:00', '10:00', { dayOfWeek: 'everyday' }),
    activity('Coding Club', '14:00', '16:00', { dayOfWeek: 'thursday' }),
    activity('Movie Afternoon', '16:30', '18:00', { dates: ['2026-12-01', '2026-12-31'] }),
    activity('English club', '17:00', '19:00', { dayOfWeek: 'everyday' }),
    // Not today: another day of the week, and dates that end before today.
    activity('Friday debate', '09:00', '10:00', { dayOfWeek: 'friday' }),
    activity('November fair', '10:00', '12:00', { dates: ['2026-11-01', '2026-11-30'] }),
  ])
  .returning();

await testDb.insert(checkins).values([
  // Today: two still in the room (no check-out, check-out after NOW), one gone.
  {
    registrationNumber: toPrint.registrationNumber,
    activityId: club.id,
    checkInTime: new Date('2026-12-10T11:05:00Z'),
  },
  {
    registrationNumber: printed.registrationNumber,
    activityId: club.id,
    checkInTime: new Date('2026-12-10T11:10:00Z'),
    checkOutTime: new Date('2026-12-10T13:00:00Z'),
  },
  {
    registrationNumber: incomplete.registrationNumber,
    activityId: morning.id,
    checkInTime: new Date('2026-12-10T05:00:00Z'),
    checkOutTime: new Date('2026-12-10T07:00:00Z'),
  },
  // 2026-12-09 at 23:00 in Antananarivo: yesterday, although it is the same UTC day as the
  // first minutes of the local day.
  {
    registrationNumber: printed.registrationNumber,
    activityId: club.id,
    checkInTime: new Date('2026-12-09T20:00:00Z'),
  },
]);

// Overdue: due 23 days ago and 2 days ago. Not overdue: returned, or due today.
await testDb.insert(bookLoans).values([
  {
    registrationNumber: toPrint.registrationNumber,
    bookTitle: 'Old one',
    borrowingDate: sql`current_date - 40`,
    expectedReturnDate: sql`current_date - 23`,
  },
  {
    registrationNumber: printed.registrationNumber,
    bookTitle: 'Recent one',
    borrowingDate: sql`current_date - 10`,
    expectedReturnDate: sql`current_date - 2`,
  },
  {
    registrationNumber: printed.registrationNumber,
    bookTitle: 'Returned',
    borrowingDate: sql`current_date - 60`,
    expectedReturnDate: sql`current_date - 50`,
    effectiveReturnDate: sql`current_date - 30`,
  },
  {
    registrationNumber: noPhoto.registrationNumber,
    bookTitle: 'Due today',
    borrowingDate: sql`current_date - 7`,
    expectedReturnDate: sql`current_date`,
  },
] as unknown as (typeof bookLoans.$inferInsert)[]);

test('activityStatuses: ended, now, the first not started is next, the others later', () => {
  const rows = [
    { startTime: '08:00:00', endTime: '10:00:00' },
    { startTime: '14:00:00', endTime: '16:00:00' },
    { startTime: '14:30:00', endTime: '15:00:00' },
    { startTime: '16:30:00', endTime: '18:00:00' },
    { startTime: '16:30:00', endTime: '17:00:00' },
    { startTime: '17:00:00', endTime: '19:00:00' },
  ];
  assert.deepEqual(activityStatuses(rows, '14:30'), [
    'ended',
    'now',
    'now',
    'next',
    'later',
    'later',
  ]);
  // An activity ends at its end time; before the first start, the first one is next.
  assert.deepEqual(activityStatuses(rows.slice(0, 2), '10:00'), ['ended', 'next']);
  assert.deepEqual(activityStatuses(rows.slice(0, 2), '07:00'), ['next', 'later']);
  assert.deepEqual(activityStatuses(rows.slice(0, 2), '23:00'), ['ended', 'ended']);
  assert.deepEqual(activityStatuses([], '12:00'), []);
});

test('getDashboardStats lists the activities of today with their check-ins of today', async () => {
  const stats = await getDashboardStats(undefined, NOW);
  assert.deepEqual(
    stats.todayActivities.map((a) => [
      a.id,
      a.name,
      a.startTime,
      a.endTime,
      a.checkinCount,
      a.status,
    ]),
    [
      [morning.id, 'Morning reading', '08:00:00', '10:00:00', 1, 'ended'],
      [club.id, 'Coding Club', '14:00:00', '16:00:00', 2, 'now'],
      [film.id, 'Movie Afternoon', '16:30:00', '18:00:00', 0, 'next'],
      [evening.id, 'English club', '17:00:00', '19:00:00', 0, 'later'],
    ]
  );
});

test('getDashboardStats counts and lists only the active activities (#92)', async () => {
  const before = await getDashboardStats(undefined, NOW);
  await testDb.update(activities).set({ isActive: false }).where(eq(activities.id, film.id));
  try {
    const stats = await getDashboardStats(undefined, NOW);
    assert.equal(stats.activities, before.activities - 1);
    assert.deepEqual(
      stats.todayActivities.map((a) => [a.id, a.status]),
      [
        [morning.id, 'ended'],
        [club.id, 'now'],
        [evening.id, 'next'],
      ]
    );
  } finally {
    await testDb.update(activities).set({ isActive: true }).where(eq(activities.id, film.id));
  }
});

test('getDashboardStats counts the visits of today in the time zone of the app', async () => {
  const stats = await getDashboardStats(undefined, NOW);
  assert.equal(stats.visitsToday, 3);
  assert.equal(stats.inRoom, 2);
  assert.equal(stats.checkins.length, 3);
  // The `date` parameter still selects the day of the check-in list.
  const yesterday = await getDashboardStats('2026-12-09', NOW);
  assert.equal(yesterday.checkins.length, 1);
  assert.equal(yesterday.visitsToday, 3);
});

test('getDashboardStats counts the overdue loans and the delay of the oldest one', async () => {
  const stats = await getDashboardStats(undefined, NOW);
  assert.deepEqual(stats.overdueLoans, { count: 2, oldestDaysLate: 23 });
});

test('getDashboardStats counts the member work queues as the member list tabs', async () => {
  const stats = await getDashboardStats(undefined, NOW);
  const counts = await getMemberCounts(memberCountsQuerySchema.parse({}), NOW);
  assert.equal(stats.cardsToPrint, 1);
  assert.equal(stats.profilesToComplete, 2);
  assert.equal(stats.cardsToPrint, counts.tabs.print);
  assert.equal(stats.profilesToComplete, counts.tabs.complete);
});

let server: Server;
let baseUrl: string;

before(() => {
  const app = express();
  app.use('/api/dashboard', dashboardRoutes);
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/dashboard`;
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

async function get(path: string, token: string) {
  const response = await fetch(`${baseUrl}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return {
    status: response.status,
    body: (await response.json()) as { data: Awaited<ReturnType<typeof getDashboardStats>> },
  };
}

test('GET /api/dashboard returns the new fields for an admin and refuses a bad date', async () => {
  const token = await tokenFor('dash-admin', 'admin');
  const { status, body } = await get('', token);
  assert.equal(status, 200);
  assert.deepEqual(body.data.overdueLoans, { count: 2, oldestDaysLate: 23 });
  assert.equal(body.data.cardsToPrint, 1);
  assert.equal(body.data.profilesToComplete, 2);
  assert.ok(Array.isArray(body.data.todayActivities));
  assert.equal(typeof body.data.visitsToday, 'number');
  assert.equal(typeof body.data.inRoom, 'number');
  assert.equal((await get('?date=not-a-date', token)).status, 422);
});

test('GET /api/dashboard empties each part the role cannot read', async () => {
  const policy = {
    active: true,
    permissions: {
      ...defaultPermissions('intern'),
      'dashboard.view': true,
      'books.view': false,
      'members.view': false,
      'members.cards': false,
      'activities.view': false,
      'checkins.view': false,
    },
  };
  await testDb
    .insert(rolePolicies)
    .values({ role: 'intern', ...policy })
    .onConflictDoUpdate({ target: rolePolicies.role, set: policy });
  const token = await tokenFor('dash-intern', 'intern');
  const { status, body } = await get('', token);
  assert.equal(status, 200);
  assert.deepEqual(body.data.overdueLoans, { count: 0, oldestDaysLate: null });
  assert.equal(body.data.cardsToPrint, 0);
  assert.equal(body.data.profilesToComplete, 0);
  assert.equal(body.data.members, 0);
  assert.deepEqual(body.data.todayActivities, []);
  assert.equal(body.data.activities, 0);
  assert.deepEqual(body.data.checkins, []);
  assert.equal(body.data.visitsToday, 0);
  assert.equal(body.data.inRoom, 0);

  const blocked = { ...policy, permissions: { ...policy.permissions, 'dashboard.view': false } };
  await testDb.update(rolePolicies).set(blocked).where(sql`${rolePolicies.role} = 'intern'`);
  assert.equal((await get('', token)).status, 403);
});

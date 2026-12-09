import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';

// Same setup as activityService.test.ts: an in-memory PostgreSQL with the real migrations.
const migrationsFolder = fileURLToPath(new URL('../src/db/migrations', import.meta.url));
const originalDirectory = process.cwd();
process.chdir(tmpdir());
process.env.DATABASE_URL = 'postgres://test:test@localhost:5432/test';
process.env.JWT_SECRET = 'test-secret';
process.env.QR_SECRET = 'test-secret';
const { db } = await import('../src/db/drizzle');
const schema = await import('../src/db/schema');
const { activityQuerySchema } = await import('../src/schemas/activitySchema');
const { DEFAULT_CHECKIN_SCHEDULE } = await import('../src/schemas/checkinScheduleSchema');
const { APP_SETTINGS_ID } = await import('../src/services/appSettingsService');
const { getActivities } = await import('../src/services/activityService');
process.chdir(originalDirectory);

const { activities, appSettings, checkins, members, users } = schema;

const testDb = drizzle(new PGlite(), { schema });
await migrate(testDb, { migrationsFolder });
for (const method of ['select', 'selectDistinct', 'insert', 'update', 'delete', 'transaction']) {
  const target = testDb as unknown as Record<string, (...args: unknown[]) => unknown>;
  mock.method(db, method as 'select', (...args: unknown[]) => target[method](...args));
}

// Wednesday 2026-12-09 21:37 in Mahajanga is Thursday 2026-12-10 08:37 in Kiritimati (UTC+14).
const now = new Date('2026-12-09T18:37:00Z');
const daysAgo = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000);

async function setTimezone(timezone: string) {
  await testDb
    .insert(appSettings)
    .values({ id: APP_SETTINGS_ID, timezone, checkinSchedule: DEFAULT_CHECKIN_SCHEDULE })
    .onConflictDoUpdate({ target: appSettings.id, set: { timezone } });
}
await setTimezone('Indian/Antananarivo');

const [user] = await testDb
  .insert(users)
  .values({ username: 'admin', email: 'admin@example.test', password: 'x' })
  .returning();
const [member] = await testDb.insert(members).values({ firstName: 'Ada' }).returning();

type Row = {
  name: string;
  days: number;
  checkins?: number;
  dayOfWeek?: 'everyday' | 'wednesday' | 'thursday' | null;
  dates?: [string, string];
};

/** Replaces the activities. `days` is the age of the activity, `checkins` its check-ins. */
async function seed(rows: Row[]) {
  await testDb.delete(checkins);
  await testDb.delete(activities);
  for (const row of rows) {
    const [activity] = await testDb
      .insert(activities)
      .values({
        name: row.name,
        isPeriodic: !row.dates,
        dayOfWeek: row.dates ? null : (row.dayOfWeek ?? 'everyday'),
        startDate: row.dates?.[0] ?? null,
        endDate: row.dates?.[1] ?? null,
        startTime: '08:00:00',
        endTime: '17:00:00',
        createdBy: user.id,
        createdAt: daysAgo(row.days),
      })
      .returning();
    if (row.checkins) {
      await testDb.insert(checkins).values(
        Array.from({ length: row.checkins }, () => ({
          registrationNumber: member.registrationNumber,
          activityId: activity.id,
        }))
      );
    }
  }
}

async function names(query: Record<string, string> = {}) {
  const result = await getActivities(activityQuerySchema.parse({ today: 'true', ...query }), now);
  return result.data.map((a) => a.name);
}

test('today=true keeps the activities of every day, of the weekday and of the date', async () => {
  await seed([
    { name: 'every', days: 1 },
    { name: 'wed', days: 2, dayOfWeek: 'wednesday' },
    { name: 'thu', days: 3, dayOfWeek: 'thursday' },
    { name: 'date-today', days: 4, dates: ['2026-12-09', '2026-12-09'] },
    { name: 'date-range', days: 5, dates: ['2026-12-01', '2026-12-31'] },
    { name: 'date-tomorrow', days: 6, dates: ['2026-12-10', '2026-12-11'] },
    { name: 'date-past', days: 7, dates: ['2026-12-01', '2026-12-08'] },
  ]);
  assert.deepEqual((await names()).sort(), ['date-range', 'date-today', 'every', 'wed']);

  // Without the flag, the list has every activity.
  const all = await getActivities(activityQuerySchema.parse({}), now);
  assert.equal(all.pagination.total, 7);
});

test('today is the day in the time zone of the app', async () => {
  await setTimezone('Pacific/Kiritimati');
  assert.deepEqual((await names()).sort(), ['date-range', 'date-tomorrow', 'every', 'thu']);
  await setTimezone('Indian/Antananarivo');
});

test('the activities of today only come first, newest first', async () => {
  await seed([
    { name: 'every-new', days: 0, checkins: 5 },
    { name: 'wed-old', days: 20, dayOfWeek: 'wednesday' },
    { name: 'every-old', days: 1, checkins: 5 },
    { name: 'date-new', days: 2, dates: ['2026-12-09', '2026-12-09'] },
  ]);
  assert.deepEqual(await names(), ['date-new', 'wed-old', 'every-new', 'every-old']);
});

test('the activities of every day follow a weighted score of freshness and check-ins', async () => {
  await seed([
    { name: 'a', days: 60, checkins: 10 }, // 0.5 * 0 + 0.5 * 1 = 0.5
    { name: 'b', days: 0 }, // 0.5 * 1 + 0.5 * 0 = 0.5, newer than a
    { name: 'c', days: 15, checkins: 8 }, // 0.5 * 0.5 + 0.5 * 0.8 = 0.65
    { name: 'd', days: 60, checkins: 2 }, // 0.5 * 0 + 0.5 * 0.2 = 0.1
    { name: 'e', days: 27 }, // 0.5 * 0.1 + 0 = 0.05
    // The check-ins of an activity of today only do not change the highest number.
    { name: 'wed', days: 3, dayOfWeek: 'wednesday', checkins: 40 },
  ]);
  assert.deepEqual(await names(), ['wed', 'c', 'b', 'a', 'd', 'e']);
});

test('freshness alone gives the order when no activity has a check-in', async () => {
  await seed([
    { name: 'a', days: 20 },
    { name: 'b', days: 5 },
    { name: 'c', days: 90 },
    { name: 'd', days: 40 },
  ]);
  // c and d have no freshness left: the newer one comes first.
  assert.deepEqual(await names(), ['b', 'a', 'd', 'c']);
});

test('the pages follow the order, and total and hasMore count the activities of today', async () => {
  await seed([
    ...Array.from({ length: 12 }, (_, index) => ({ name: `e${index}`, days: index })),
    { name: 'thu', days: 0, dayOfWeek: 'thursday' as const },
  ]);
  const page = (offset: number) =>
    getActivities(
      activityQuerySchema.parse({ today: 'true', limit: '10', offset: `${offset}` }),
      now
    );
  const first = await page(0);
  const second = await page(10);
  assert.deepEqual(first.pagination, { offset: 0, limit: 10, total: 12, hasMore: true });
  assert.deepEqual(second.pagination, { offset: 10, limit: 10, total: 12, hasMore: false });
  assert.deepEqual(
    [...first.data, ...second.data].map((a) => a.name),
    Array.from({ length: 12 }, (_, index) => `e${index}`)
  );
  assert.equal(
    (await testDb.select().from(activities).where(eq(activities.name, 'thu'))).length,
    1
  );
});

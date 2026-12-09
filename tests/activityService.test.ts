import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';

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
const { getActivities } = await import('../src/services/activityService');
process.chdir(originalDirectory);

const { activities, checkins, members, users } = schema;

const testDb = drizzle(new PGlite(), { schema });
await migrate(testDb, { migrationsFolder });
for (const method of ['select', 'selectDistinct', 'insert', 'update', 'delete', 'transaction']) {
  const target = testDb as unknown as Record<string, (...args: unknown[]) => unknown>;
  mock.method(db, method as 'select', (...args: unknown[]) => target[method](...args));
}

const [user] = await testDb
  .insert(users)
  .values({ username: 'admin', email: 'admin@example.test', password: 'x' })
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

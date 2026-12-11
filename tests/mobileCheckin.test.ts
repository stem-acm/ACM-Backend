import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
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
const { DAYS, DEFAULT_CHECKIN_SCHEDULE } = await import('../src/schemas/checkinScheduleSchema');
const { APP_SETTINGS_ID } = await import('../src/services/appSettingsService');
const { createCheckin, OWN_BADGE } = await import('../src/services/checkinService');
const { signQRCode } = await import('../src/utils/qrUtils');
const { generateToken } = await import('../src/utils/jwtUtils');
const { default: checkinRoutes } = await import('../src/routes/checkinRoutes');
process.chdir(originalDirectory);

type RoleName = 'admin' | 'volunteer' | 'checkin';
const { activities, appSettings, auditLogs, checkins, members, users } = schema;

const testDb = drizzle(new PGlite(), { schema });
await migrate(testDb, { migrationsFolder });
for (const method of ['select', 'selectDistinct', 'insert', 'update', 'delete', 'transaction']) {
  const target = testDb as unknown as Record<string, (...args: unknown[]) => unknown>;
  mock.method(db, method as 'select', (...args: unknown[]) => target[method](...args));
}

async function newUser(username: string, role: RoleName) {
  const [row] = await testDb
    .insert(users)
    .values({ username, email: `${username}@test.local`, password: 'x', role })
    .returning();
  return {
    id: row.id,
    actor: { id: row.id, username: row.username, role },
    token: generateToken({ id: row.id, username: row.username, email: row.email }),
  };
}

const admin = await newUser('boss', 'admin');
const volunteer = await newUser('soa', 'volunteer');
const kiosk = await newUser('kiosk', 'checkin');

const [member] = await testDb
  .insert(members)
  .values({ firstName: 'Miora', lastName: 'Rakoto' })
  .returning();
const [other] = await testDb.insert(members).values({ firstName: 'Hery' }).returning();
const [activity] = await testDb
  .insert(activities)
  .values({ name: 'English Club', startTime: '14:00', endTime: '16:00', createdBy: admin.id })
  .returning();

/** The body of a check-in of `member`. */
function body(extra: Record<string, unknown> = {}) {
  return {
    registrationNumber: member.registrationNumber,
    signature: signQRCode(member.registrationNumber).signature,
    activityId: activity.id,
    ...extra,
  };
}

async function clearCheckins() {
  await testDb.delete(checkins);
}

async function allCheckins() {
  return testDb.select().from(checkins).orderBy(asc(checkins.id));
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

/** Opens every day from 00:00 to 23:59, so that the real clock of the route is in a slot. */
async function openAllDay() {
  const schedule = Object.fromEntries(
    DAYS.map((day) => [day, { open: true, slots: [{ start: '00:00', end: '23:59' }] }])
  );
  await testDb
    .update(appSettings)
    .set({ checkinSchedule: schedule })
    .where(eq(appSettings.id, APP_SETTINGS_ID));
}

async function resetSchedule() {
  await testDb
    .update(appSettings)
    .set({ checkinSchedule: DEFAULT_CHECKIN_SCHEDULE })
    .where(eq(appSettings.id, APP_SETTINGS_ID));
}

async function withServer(run: (baseUrl: string) => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.use('/api/checkins', checkinRoutes);
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function call(url: string, token: string | null, method = 'GET', payload?: unknown) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(url, {
    method,
    headers,
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const json = response.headers.get('content-type')?.includes('application/json');
  return { status: response.status, body: json ? await response.json() : null };
}

// 2026-11-10 is a Tuesday. Mahajanga (Indian/Antananarivo) is UTC+3. The default schedule
// has 08:00–12:00 and 15:00–18:00 on Tuesday.
const TUESDAY_0900 = new Date('2026-11-10T06:00:00.000Z');

// --- #110: audit log of a mobile check-in -------------------------------------------------

test('a mobile check-in writes one checkin.created log with the actor and the member', async () => {
  await clearCheckins();
  const from = await lastLogId();
  const created = await createCheckin(
    body({ source: 'mobile', checkOutTime: '2026-11-10T08:30:00.000Z' }),
    volunteer.actor,
    TUESDAY_0900
  );
  const logs = await logsSince(from);
  assert.equal(logs.length, 1);
  const [log] = logs;
  assert.equal(log.type, 'checkin.created');
  assert.equal(log.actorId, volunteer.id);
  assert.equal(log.actorUsername, 'soa');
  assert.equal(log.actorRole, 'volunteer');
  assert.equal(log.entity, 'checkins');
  assert.equal(log.entityId, String(created.id));
  assert.equal(log.entityLabel, 'RAKOTO Miora, English Club');
  assert.equal(log.parentEntity, 'members');
  assert.equal(log.parentId, String(member.registrationNumber));
  assert.equal(log.parentLabel, 'RAKOTO Miora');
  assert.deepEqual(log.changes, {
    activityId: activity.id,
    activityName: 'English Club',
    checkInTime: '2026-11-10T06:00:00.000Z',
    checkOutTime: '2026-11-10T08:30:00.000Z',
  });
  assert.equal(JSON.stringify(log).includes(body().signature), false);
  await clearCheckins();
});

test('a mobile check-in without a leaving time logs checkOutTime null', async () => {
  await clearCheckins();
  const from = await lastLogId();
  await createCheckin(body({ source: 'mobile' }), volunteer.actor, TUESDAY_0900);
  const [log] = await logsSince(from);
  assert.equal((log.changes as Record<string, unknown>).checkOutTime, null);
  await clearCheckins();
});

test('a check-in without source writes no log', async () => {
  await clearCheckins();
  const from = await lastLogId();
  await createCheckin(body(), kiosk.actor, TUESDAY_0900);
  assert.equal((await allCheckins()).length, 1);
  assert.deepEqual(await logsSince(from), []);
  await clearCheckins();
});

test('a refused mobile check-in writes no log and no check-in', async () => {
  await clearCheckins();
  await createCheckin(body(), kiosk.actor, TUESDAY_0900);
  const before = await allCheckins();
  const from = await lastLogId();
  const mobile = (extra: Record<string, unknown>, now: Date) =>
    createCheckin(body({ source: 'mobile', ...extra }), volunteer.actor, now);

  // Second scan in the same slot.
  await assert.rejects(mobile({}, new Date('2026-11-10T07:00:00.000Z')), {
    message: 'Already scanned for this half day',
  });
  // Forged badge.
  await assert.rejects(mobile({ signature: 'abc' }, TUESDAY_0900), {
    message: 'Invalid QR code signature',
  });
  // Outside all slots: Tuesday 13:00.
  await assert.rejects(mobile({}, new Date('2026-11-10T10:00:00.000Z')));
  // Leaving time before the check-in time.
  await assert.rejects(
    mobile({ checkOutTime: '2026-11-10T12:00:00.000Z' }, new Date('2026-11-10T12:30:00.000Z')),
    { message: 'Check-out time must be after check-in time' }
  );
  // Unknown activity.
  await assert.rejects(mobile({ activityId: 999999 }, new Date('2026-11-10T12:30:00.000Z')), {
    message: 'Activity not found',
  });

  assert.deepEqual(await allCheckins(), before);
  assert.deepEqual(await logsSince(from), []);
  await clearCheckins();
});

test('when the audit log cannot be written, the mobile check-in is not created', async () => {
  await clearCheckins();
  await testDb.execute(sql`ALTER TABLE audit_logs RENAME TO audit_logs_off`);
  try {
    await assert.rejects(createCheckin(body({ source: 'mobile' }), volunteer.actor, TUESDAY_0900));
  } finally {
    await testDb.execute(sql`ALTER TABLE audit_logs_off RENAME TO audit_logs`);
  }
  assert.deepEqual(await allCheckins(), []);
});

test('POST /api/checkins: source mobile logs the signed-in user, no source logs nothing', async () => {
  await clearCheckins();
  await openAllDay();
  try {
    await withServer(async (api) => {
      const url = `${api}/checkins`;
      assert.equal((await call(url, null, 'POST', body({ source: 'mobile' }))).status, 401);

      const wrong = await call(url, volunteer.token, 'POST', body({ source: 'kiosk' }));
      assert.equal(wrong.status, 422);
      assert.deepEqual(await allCheckins(), []);

      let from = await lastLogId();
      const mobile = await call(url, volunteer.token, 'POST', body({ source: 'mobile' }));
      assert.equal(mobile.status, 201);
      assert.equal(mobile.body.message, 'Checkin created successfully');
      assert.equal(mobile.body.data.registrationNumber, member.registrationNumber);
      assert.equal('source' in mobile.body.data, false);
      const logs = await logsSince(from);
      assert.equal(logs.length, 1);
      assert.equal(logs[0].type, 'checkin.created');
      assert.equal(logs[0].actorId, volunteer.id);
      assert.equal(logs[0].entityId, String(mobile.body.data.id));
      assert.equal(logs[0].parentId, String(member.registrationNumber));

      // The same badge again in the slot: refused as today, with no log.
      from = await lastLogId();
      const again = await call(url, volunteer.token, 'POST', body({ source: 'mobile' }));
      assert.equal(again.status, 400);
      assert.equal(again.body.message, 'Already scanned for this half day');
      assert.deepEqual(await logsSince(from), []);
      assert.equal((await allCheckins()).length, 1);

      await clearCheckins();
      from = await lastLogId();
      const atKiosk = await call(url, kiosk.token, 'POST', body());
      assert.equal(atKiosk.status, 201);
      assert.deepEqual(await logsSince(from), []);
    });
  } finally {
    await resetSchedule();
    await clearCheckins();
  }
});

// --- #111: own badge refused --------------------------------------------------------------

/** The body of a check-in of the member `registrationNumber`. */
function badgeOf(registrationNumber: number, extra: Record<string, unknown> = {}) {
  return body({
    registrationNumber,
    signature: signQRCode(registrationNumber).signature,
    ...extra,
  });
}

async function setLink(userId: number, memberId: number | null) {
  await testDb.update(users).set({ memberId }).where(eq(users.id, userId));
}

test('createCheckin refuses the member linked to the actor, for every source', async () => {
  await clearCheckins();
  const linked = { ...volunteer.actor, memberId: member.registrationNumber };
  const from = await lastLogId();
  for (const extra of [{}, { source: 'mobile' }]) {
    await assert.rejects(createCheckin(body(extra), linked, TUESDAY_0900), { message: OWN_BADGE });
  }
  assert.deepEqual(await allCheckins(), []);
  assert.deepEqual(await logsSince(from), []);

  // A forged badge with the number of the linked member keeps its present error.
  await assert.rejects(createCheckin(body({ signature: 'abc' }), linked, TUESDAY_0900), {
    message: 'Invalid QR code signature',
  });

  // The badge of another member is accepted.
  const created = await createCheckin(badgeOf(other.registrationNumber), linked, TUESDAY_0900);
  assert.equal(created.registrationNumber, other.registrationNumber);
  // An actor with no linked member is not concerned.
  for (const actor of [volunteer.actor, { ...volunteer.actor, memberId: null }]) {
    await clearCheckins();
    const row = await createCheckin(body(), actor, TUESDAY_0900);
    assert.equal(row.registrationNumber, member.registrationNumber);
  }
  await clearCheckins();
});

test('POST /api/checkins: own badge 403 OWN_BADGE, other badge and account with no link 201', async () => {
  await clearCheckins();
  await openAllDay();
  await setLink(volunteer.id, member.registrationNumber);
  try {
    await withServer(async (api) => {
      const url = `${api}/checkins`;
      const from = await lastLogId();
      for (const extra of [{}, { source: 'mobile' }]) {
        const own = await call(url, volunteer.token, 'POST', body(extra));
        assert.equal(own.status, 403);
        assert.deepEqual(own.body, {
          success: false,
          message: 'You cannot check in your own badge',
          code: 'OWN_BADGE',
          data: null,
        });
      }
      assert.deepEqual(await allCheckins(), []);
      assert.deepEqual(await logsSince(from), []);

      // A forged badge still gives its present error.
      const forged = await call(url, volunteer.token, 'POST', body({ signature: 'abc' }));
      assert.equal(forged.status, 400);
      assert.equal(forged.body.message, 'Invalid QR code signature');
      assert.equal('code' in forged.body, false);

      // The badge of another member is accepted.
      const next = await call(
        url,
        volunteer.token,
        'POST',
        badgeOf(other.registrationNumber, { source: 'mobile' })
      );
      assert.equal(next.status, 201);
      assert.equal(next.body.data.registrationNumber, other.registrationNumber);

      // Accounts with no linked member check in the same member: the kiosk and an admin.
      const atKiosk = await call(url, kiosk.token, 'POST', body());
      assert.equal(atKiosk.status, 201);
      await clearCheckins();
      const byAdmin = await call(url, admin.token, 'POST', body({ source: 'mobile' }));
      assert.equal(byAdmin.status, 201);
    });
  } finally {
    await setLink(volunteer.id, null);
    await resetSchedule();
    await clearCheckins();
  }
});

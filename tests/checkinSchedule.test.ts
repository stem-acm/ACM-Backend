import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import express from 'express';

// The services use the shared `db`. These tests send its queries to an in-memory
// PostgreSQL (PGlite) that runs the real migrations: no local database is needed.
const migrationsFolder = fileURLToPath(new URL('../src/db/migrations', import.meta.url));
const originalDirectory = process.cwd();
process.chdir(tmpdir());
process.env.DATABASE_URL = 'postgres://test:test@localhost:5432/test';
process.env.JWT_SECRET = 'test-secret';
process.env.QR_SECRET = 'test-secret';
delete process.env.MAX_REQUEST_LIMIT;
const { db } = await import('../src/db/drizzle');
const schema = await import('../src/db/schema');
const { DEFAULT_CHECKIN_SCHEDULE } = await import('../src/schemas/checkinScheduleSchema');
const { DEFAULT_TIMEZONE } = await import('../src/schemas/timezoneSchema');
const { APP_SETTINGS_ID } = await import('../src/services/appSettingsService');
const { CHECKIN_SCHEDULE_KEY, getCheckinSchedule, saveCheckinSchedule } = await import(
  '../src/services/checkinScheduleService'
);
const { ACTIVITY_INACTIVE, createCheckin } = await import('../src/services/checkinService');
const { signQRCode } = await import('../src/utils/qrUtils');
const { generateToken } = await import('../src/utils/jwtUtils');
const { default: settingsRoutes } = await import('../src/routes/settingsRoutes');
const { default: checkinRoutes } = await import('../src/routes/checkinRoutes');
const { default: sseRoutes } = await import('../src/routes/sseRoutes');
const { default: eventEmitter } = await import('../src/utils/eventEmitter');
process.chdir(originalDirectory);

type CheckinSchedule = typeof DEFAULT_CHECKIN_SCHEDULE;
const { activities, appSettings, auditLogs, checkins, members, rolePolicies, users } = schema;

const testDb = drizzle(new PGlite(), { schema });
await migrate(testDb, { migrationsFolder });
for (const method of ['select', 'selectDistinct', 'insert', 'update', 'delete', 'transaction']) {
  const target = testDb as unknown as Record<string, (...args: unknown[]) => unknown>;
  mock.method(db, method as 'select', (...args: unknown[]) => target[method](...args));
}

async function newUser(username: string, role: 'admin' | 'intern' | 'volunteer') {
  const [row] = await testDb
    .insert(users)
    .values({ username, email: `${username}@test.local`, password: 'x', role })
    .returning();
  return {
    actor: { id: row.id, username: row.username, role },
    token: generateToken({ id: row.id, username: row.username, email: row.email }),
  };
}

const admin = await newUser('boss', 'admin');
const intern = await newUser('fanja', 'intern');
const volunteer = await newUser('soa', 'volunteer');

function copy(): CheckinSchedule {
  return structuredClone(DEFAULT_CHECKIN_SCHEDULE);
}

async function storedRow() {
  const [row] = await testDb.select().from(appSettings).where(eq(appSettings.id, APP_SETTINGS_ID));
  return row;
}

async function storedValue(): Promise<unknown> {
  return (await storedRow())?.checkinSchedule;
}

async function resetSchedule() {
  await testDb
    .update(appSettings)
    .set({ checkinSchedule: DEFAULT_CHECKIN_SCHEDULE })
    .where(eq(appSettings.id, APP_SETTINGS_ID));
}

async function scheduleLogs(fromId: number) {
  return testDb
    .select()
    .from(auditLogs)
    .where(and(gt(auditLogs.id, fromId), eq(auditLogs.type, 'checkin_schedule.updated')))
    .orderBy(asc(auditLogs.id));
}

async function lastLogId(): Promise<number> {
  const [row] = await testDb
    .select({ max: sql<number>`coalesce(max(${auditLogs.id}), 0)` })
    .from(auditLogs);
  return Number(row.max);
}

async function withServer(run: (baseUrl: string) => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.use('/api/settings', settingsRoutes);
  app.use('/api/checkins', checkinRoutes);
  app.use('/api/sse', sseRoutes);
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api`);
  } finally {
    // An open SSE stream is not idle: close it so that the suite does not wait for it.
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

// --- Storage ----------------------------------------------------------------------------

test('the migration stores the default schedule', async () => {
  assert.deepEqual(await storedValue(), DEFAULT_CHECKIN_SCHEDULE);
  assert.deepEqual(await getCheckinSchedule(), DEFAULT_CHECKIN_SCHEDULE);
});

test('without a row or with an invalid value, the default schedule is used', async () => {
  await testDb.delete(appSettings).where(eq(appSettings.id, APP_SETTINGS_ID));
  assert.deepEqual(await getCheckinSchedule(), DEFAULT_CHECKIN_SCHEDULE);

  await testDb.insert(appSettings).values({ id: APP_SETTINGS_ID, checkinSchedule: { monday: 1 } });
  assert.deepEqual(await getCheckinSchedule(), DEFAULT_CHECKIN_SCHEDULE);
  await resetSchedule();
});

test('the first save without a row stores the schedule even when nothing changed', async () => {
  await testDb.delete(appSettings).where(eq(appSettings.id, APP_SETTINGS_ID));
  const from = await lastLogId();
  const saved = await saveCheckinSchedule(copy(), admin.actor);
  assert.deepEqual(saved, DEFAULT_CHECKIN_SCHEDULE);
  const row = await storedRow();
  assert.deepEqual(row?.checkinSchedule, DEFAULT_CHECKIN_SCHEDULE);
  assert.equal(row?.timezone, DEFAULT_TIMEZONE);
  assert.deepEqual(await scheduleLogs(from), []);
});

test('saving the schedule leaves the time zone unchanged', async () => {
  await testDb
    .update(appSettings)
    .set({ timezone: 'Europe/Paris' })
    .where(eq(appSettings.id, APP_SETTINGS_ID));
  try {
    const changed = copy();
    changed.saturday = { open: false, slots: [] };
    await saveCheckinSchedule(changed, admin.actor);
    const row = await storedRow();
    assert.deepEqual(row?.checkinSchedule, changed);
    assert.equal(row?.timezone, 'Europe/Paris');
  } finally {
    await testDb
      .update(appSettings)
      .set({ timezone: DEFAULT_TIMEZONE, checkinSchedule: DEFAULT_CHECKIN_SCHEDULE })
      .where(eq(appSettings.id, APP_SETTINGS_ID));
  }
});

// --- Settings API -------------------------------------------------------------------------

test('GET and PUT /api/settings/checkin-schedule are for admins only', async () => {
  await withServer(async (api) => {
    const url = `${api}/settings/checkin-schedule`;
    assert.equal((await call(url, null)).status, 401);
    assert.equal((await call(url, null, 'PUT', copy())).status, 401);
    for (const user of [intern, volunteer]) {
      assert.equal((await call(url, user.token)).status, 403);
      assert.equal((await call(url, user.token, 'PUT', copy())).status, 403);
    }
    const read = await call(url, admin.token);
    assert.equal(read.status, 200);
    assert.deepEqual(read.body, {
      success: true,
      message: 'Check-in schedule',
      data: DEFAULT_CHECKIN_SCHEDULE,
    });
    const write = await call(url, admin.token, 'PUT', copy());
    assert.equal(write.status, 200);
    assert.equal(write.body.message, 'Check-in schedule updated');
    assert.deepEqual(write.body.data, DEFAULT_CHECKIN_SCHEDULE);
  });
  assert.deepEqual(await storedValue(), DEFAULT_CHECKIN_SCHEDULE);
});

test('an invalid PUT answers 422 with the wrong fields and changes nothing', async () => {
  const invalid = copy();
  invalid.tuesday.slots[0] = { start: '12:00', end: '08:00' };
  invalid.thursday = { open: true, slots: [] };
  const from = await lastLogId();
  await withServer(async (api) => {
    const response = await call(`${api}/settings/checkin-schedule`, admin.token, 'PUT', invalid);
    assert.equal(response.status, 422);
    assert.equal(response.body.success, false);
    assert.deepEqual(response.body.data.errors, [
      { field: 'tuesday.slots.0.end', message: 'End must be after start.' },
      { field: 'thursday.slots', message: 'Add a slot or close the day.' },
    ]);
    assert.equal(response.body.message, 'End must be after start.,Add a slot or close the day.');
  });
  assert.deepEqual(await storedValue(), DEFAULT_CHECKIN_SCHEDULE);
  assert.deepEqual(await scheduleLogs(from), []);
});

test('closing Sunday writes one log with the Sunday before and after', async () => {
  const closed = copy();
  closed.sunday = { open: false, slots: [{ start: '08:00', end: '12:00' }] };
  const from = await lastLogId();
  await withServer(async (api) => {
    const response = await call(`${api}/settings/checkin-schedule`, admin.token, 'PUT', closed);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.data.sunday, { open: false, slots: [] });
  });
  const logs = await scheduleLogs(from);
  assert.equal(logs.length, 1);
  const [log] = logs;
  assert.equal(log.actorId, admin.actor.id);
  assert.equal(log.actorUsername, 'boss');
  assert.equal(log.actorRole, 'admin');
  assert.equal(log.entity, 'app_settings');
  assert.equal(log.entityId, CHECKIN_SCHEDULE_KEY);
  assert.equal(log.entityLabel, CHECKIN_SCHEDULE_KEY);
  assert.deepEqual(log.changes, {
    sunday: {
      before: DEFAULT_CHECKIN_SCHEDULE.sunday,
      after: { open: false, slots: [] },
    },
  });

  // The same schedule again: no change, no log.
  const again = await lastLogId();
  await withServer(async (api) => {
    const response = await call(`${api}/settings/checkin-schedule`, admin.token, 'PUT', closed);
    assert.equal(response.status, 200);
  });
  assert.deepEqual(await scheduleLogs(again), []);
  await resetSchedule();
});

test('saving the schedule or the time zone tells the kiosks to read it again', async () => {
  let events = 0;
  const onSchedule = () => {
    events += 1;
  };
  eventEmitter.scheduleEmitter.onSchedule(onSchedule);
  try {
    await withServer(async (api) => {
      const changed = copy();
      changed.sunday = { open: false, slots: [] };
      assert.equal(
        (await call(`${api}/settings/checkin-schedule`, admin.token, 'PUT', changed)).status,
        200
      );
      assert.equal(events, 1);

      assert.equal(
        (await call(`${api}/settings/timezone`, admin.token, 'PUT', { timezone: 'UTC' })).status,
        200
      );
      assert.equal(events, 2);
    });
  } finally {
    eventEmitter.scheduleEmitter.removeScheduleListener(onSchedule);
    await testDb
      .update(appSettings)
      .set({ timezone: DEFAULT_TIMEZONE, checkinSchedule: DEFAULT_CHECKIN_SCHEDULE })
      .where(eq(appSettings.id, APP_SETTINGS_ID));
  }
});

test('GET /api/sse/schedule streams a schedule-updated event after a save', async () => {
  await withServer(async (api) => {
    const controller = new AbortController();
    const response = await fetch(`${api}/sse/schedule`, {
      headers: { Authorization: `Bearer ${admin.token}` },
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);

    assert.ok(response.body, 'the stream has a body');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const readUntil = async (text: string) => {
      while (!buffer.includes(text)) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
      }
      assert.ok(buffer.includes(text), `missing ${text} in ${buffer}`);
    };
    try {
      await readUntil('"type":"connected"');
      assert.equal(
        (await call(`${api}/settings/checkin-schedule`, admin.token, 'PUT', copy())).status,
        200
      );
      await readUntil('"type":"schedule-updated"');
    } finally {
      controller.abort();
    }
  });
  await resetSchedule();
});

test('GET /api/sse/schedule requires the check-in permission', async () => {
  await withServer(async (api) => {
    assert.equal((await call(`${api}/sse/schedule`, null)).status, 401);
  });
});

test('when writeLog fails, the schedule is not changed', async () => {
  const changed = copy();
  changed.monday = { open: false, slots: [] };
  await testDb.execute(sql`alter table audit_logs rename to audit_logs_unavailable`);
  try {
    await assert.rejects(saveCheckinSchedule(changed, admin.actor));
  } finally {
    await testDb.execute(sql`alter table audit_logs_unavailable rename to audit_logs`);
  }
  assert.deepEqual(await storedValue(), DEFAULT_CHECKIN_SCHEDULE);
});

// --- Kiosk API ----------------------------------------------------------------------------

test('GET /api/checkins/schedule is open to the users who can create check-ins', async () => {
  await withServer(async (api) => {
    const url = `${api}/checkins/schedule`;
    assert.equal((await call(url, null)).status, 401);
    // Volunteers cannot read check-ins: a 200 also shows that `/:registrationNumber`
    // does not take this path.
    for (const user of [volunteer, intern]) {
      const response = await call(url, user.token);
      assert.equal(response.status, 200);
      assert.deepEqual(response.body, {
        success: true,
        message: 'Check-in schedule',
        data: { timezone: 'Indian/Antananarivo', schedule: DEFAULT_CHECKIN_SCHEDULE },
      });
    }

    const changed = copy();
    changed.saturday = { open: true, slots: [{ start: '10:00', end: '13:00' }] };
    assert.equal(
      (await call(`${api}/settings/checkin-schedule`, admin.token, 'PUT', changed)).status,
      200
    );
    assert.deepEqual((await call(url, volunteer.token)).body.data.schedule, changed);

    // Updating stays admin-only.
    assert.equal((await call(url, admin.token, 'PUT', changed)).status, 404);
    assert.equal(
      (await call(`${api}/settings/checkin-schedule`, volunteer.token, 'PUT', copy())).status,
      403
    );
  });
  await resetSchedule();
});

test('GET /api/checkins/schedule answers 403 to a role without checkins.create', async () => {
  const [stored] = await testDb.select().from(rolePolicies).where(eq(rolePolicies.role, 'intern'));
  await testDb
    .update(rolePolicies)
    .set({ permissions: { ...stored.permissions, 'checkins.create': false } })
    .where(eq(rolePolicies.role, 'intern'));
  try {
    await withServer(async (api) => {
      assert.equal((await call(`${api}/checkins/schedule`, intern.token)).status, 403);
    });
  } finally {
    await testDb
      .update(rolePolicies)
      .set({ permissions: stored.permissions })
      .where(eq(rolePolicies.role, 'intern'));
  }
});

// --- Check-in validation ------------------------------------------------------------------

const [member] = await testDb
  .insert(members)
  .values({ firstName: 'Miora', lastName: 'Rakoto' })
  .returning();
const [activity] = await testDb
  .insert(activities)
  .values({ name: 'English Club', startTime: '14:00', endTime: '16:00', createdBy: admin.actor.id })
  .returning();

/** A scan at the instant `checkInTime`, as if the server clock showed that time. */
function scan(checkInTime: string) {
  return createCheckin(
    {
      registrationNumber: member.registrationNumber,
      signature: signQRCode(member.registrationNumber).signature,
      activityId: activity.id,
    },
    admin.actor,
    new Date(checkInTime)
  );
}

async function clearCheckins() {
  await testDb.delete(checkins).where(eq(checkins.registrationNumber, member.registrationNumber));
}

test('a scan on Monday 09:00 is accepted with the default schedule', async () => {
  await clearCheckins();
  const created = await scan('2026-11-09T06:00:00.000Z'); // Monday 09:00 in Mahajanga
  assert.equal(created.registrationNumber, member.registrationNumber);
  await clearCheckins();
});

test('a scan on a closed day or outside the slots is refused', async () => {
  await clearCheckins();
  const closed = copy();
  closed.sunday = { open: false, slots: [] };
  await saveCheckinSchedule(closed, admin.actor);
  try {
    await assert.rejects(scan('2026-11-15T07:00:00.000Z'), {
      message: 'Check-in is closed on Sunday.',
    });
    await assert.rejects(scan('2026-11-10T10:00:00.000Z'), {
      message: 'Check-in on Tuesday is allowed 08:00–12:00, 15:00–18:00.',
    });
  } finally {
    await resetSchedule();
  }
  const rows = await testDb
    .select()
    .from(checkins)
    .where(eq(checkins.registrationNumber, member.registrationNumber));
  assert.deepEqual(rows, []);
});

test('one scan per slot: the same slot is refused, another slot is accepted', async () => {
  await clearCheckins();
  await scan('2026-11-10T05:30:00.000Z'); // Tuesday 08:30
  await assert.rejects(scan('2026-11-10T08:00:00.000Z'), {
    message: 'Already scanned for this half day',
  });
  await scan('2026-11-10T12:30:00.000Z'); // Tuesday 15:30
  // Wednesday 08:30 is another day.
  await scan('2026-11-11T05:30:00.000Z');
  await clearCheckins();
});

test('the route uses the server clock, not the checkInTime of the request (#65)', async () => {
  await clearCheckins();
  const now = new Date();
  // Today, in the time zone of the app, has one slot that starts in two hours: the server
  // clock is outside it, and a checkInTime inside it must not open the check-in.
  // `inSlot` is hh:10 two hours from now; Mahajanga is UTC+3, so the minutes are the same.
  const inSlot = new Date(now.getTime() + 2 * 3600_000);
  inSlot.setUTCMinutes(10, 0, 0);
  const hour = (inSlot.getUTCHours() + 3) % 24;
  const pad = (value: number) => String(value).padStart(2, '0');
  const day = now
    .toLocaleDateString('en-GB', { weekday: 'long', timeZone: DEFAULT_TIMEZONE })
    .toLowerCase() as keyof CheckinSchedule;
  const later = copy();
  later[day] = { open: true, slots: [{ start: `${pad(hour)}:00`, end: `${pad(hour)}:30` }] };
  await saveCheckinSchedule(later, admin.actor);
  try {
    await withServer(async (api) => {
      const response = await call(`${api}/checkins`, admin.token, 'POST', {
        registrationNumber: member.registrationNumber,
        signature: signQRCode(member.registrationNumber).signature,
        activityId: activity.id,
        checkInTime: inSlot.toISOString(),
      });
      assert.equal(response.status, 400);
      assert.match(response.body.message, /is allowed|is closed/);
    });
    const rows = await testDb
      .select()
      .from(checkins)
      .where(eq(checkins.registrationNumber, member.registrationNumber));
    assert.deepEqual(rows, []);
  } finally {
    await resetSchedule();
    await clearCheckins();
  }
});

test('a check-out time before the server clock is refused', async () => {
  await clearCheckins();
  await assert.rejects(
    createCheckin(
      {
        registrationNumber: member.registrationNumber,
        signature: signQRCode(member.registrationNumber).signature,
        activityId: activity.id,
        checkOutTime: '2026-11-09T05:00:00.000Z',
      },
      admin.actor,
      new Date('2026-11-09T06:00:00.000Z') // Monday 09:00 in Mahajanga
    ),
    { message: 'Check-out time must be after check-in time' }
  );
});

test('earlier scans get their slot from the current schedule', async () => {
  await clearCheckins();
  await scan('2026-11-11T06:00:00.000Z'); // Wednesday 09:00, slot wednesday-08:00
  const changed = copy();
  changed.wednesday.slots = [{ start: '08:30', end: '12:00' }];
  await saveCheckinSchedule(changed, admin.actor);
  try {
    // 09:00 and 10:00 are both in the new slot wednesday-08:30.
    await assert.rejects(scan('2026-11-11T07:00:00.000Z'), {
      message: 'Already scanned for this half day',
    });

    // A scan that is now outside all slots does not block the new slot.
    await clearCheckins();
    await scan('2026-11-11T05:45:00.000Z'); // Wednesday 08:45
    const later = copy();
    later.wednesday.slots = [{ start: '09:00', end: '12:00' }];
    await saveCheckinSchedule(later, admin.actor);
    await scan('2026-11-11T07:00:00.000Z'); // Wednesday 10:00
  } finally {
    await resetSchedule();
    await clearCheckins();
  }
});

test('an inactive activity refuses a check-in with 409 and keeps its check-ins (#92)', async () => {
  await clearCheckins();
  await scan('2026-11-09T06:00:00.000Z'); // Monday 09:00: accepted while the activity is active
  await testDb.update(activities).set({ isActive: false }).where(eq(activities.id, activity.id));
  try {
    await assert.rejects(scan('2026-11-09T12:30:00.000Z'), { message: ACTIVITY_INACTIVE });
    await withServer(async (api) => {
      const response = await call(`${api}/checkins`, admin.token, 'POST', {
        registrationNumber: member.registrationNumber,
        signature: signQRCode(member.registrationNumber).signature,
        activityId: activity.id,
      });
      assert.equal(response.status, 409);
      assert.equal(response.body.message, ACTIVITY_INACTIVE);
    });
    const rows = await testDb
      .select()
      .from(checkins)
      .where(eq(checkins.registrationNumber, member.registrationNumber));
    assert.equal(rows.length, 1);
  } finally {
    await testDb.update(activities).set({ isActive: true }).where(eq(activities.id, activity.id));
    await clearCheckins();
  }
});

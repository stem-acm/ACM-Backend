import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { and, asc, desc, eq, gt, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import express from 'express';

// Visitors and visitor badges (#56). Same setup as checkinVerify.test.ts: the services use the
// shared `db`, whose queries go to an in-memory PostgreSQL (PGlite) that runs the real
// migrations.
const migrationsFolder = fileURLToPath(new URL('../src/db/migrations', import.meta.url));
const originalDirectory = process.cwd();
process.chdir(tmpdir());
process.env.DATABASE_URL = 'postgres://test:test@localhost:5432/test';
process.env.JWT_SECRET = 'test-secret';
process.env.QR_SECRET = 'test-secret';
delete process.env.MAX_REQUEST_LIMIT;
const { db } = await import('../src/db/drizzle');
const schema = await import('../src/db/schema');
const { defaultPermissions } = await import('../src/services/accessService');
const { deleteActivity } = await import('../src/services/activityService');
const { createCheckin, deleteCheckin, getCheckins, getInRoomCheckins, toInRoomItem, verifyBadge } =
  await import('../src/services/checkinService');
const { getDashboardStats } = await import('../src/services/dashboardService');
const { createVisitorBadge, deleteVisitorBadge, updateVisitorBadge } = await import(
  '../src/services/visitorBadgeService'
);
const { checkinQuerySchema, createCheckinSchema, verifyBadgeSchema } = await import(
  '../src/schemas/checkinSchema'
);
const { signQRCode, signVisitorBadge, verifyQRCode, verifyVisitorBadge } = await import(
  '../src/utils/qrUtils'
);
const { generateToken } = await import('../src/utils/jwtUtils');
const { default: checkinRoutes } = await import('../src/routes/checkinRoutes');
const { default: visitorBadgeRoutes } = await import('../src/routes/visitorBadgeRoutes');
process.chdir(originalDirectory);

const { activities, auditLogs, checkins, members, visitorBadges, users } = schema;

const testDb = drizzle(new PGlite(), { schema });
await migrate(testDb, { migrationsFolder });
for (const method of ['select', 'selectDistinct', 'insert', 'update', 'delete', 'transaction']) {
  const target = testDb as unknown as Record<string, (...args: unknown[]) => unknown>;
  mock.method(db, method as 'select', (...args: unknown[]) => target[method](...args));
}

type RoleName = 'admin' | 'intern' | 'volunteer' | 'checkin';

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
const intern = await newUser('fanja', 'intern');
const volunteer = await newUser('soa', 'volunteer');
const kiosk = await newUser('kiosk', 'checkin');

const [member] = await testDb
  .insert(members)
  .values({ firstName: 'Miora', lastName: 'Rakoto' })
  .returning();
const [open] = await testDb
  .insert(activities)
  .values({
    name: 'Open lab',
    dayOfWeek: 'everyday',
    startTime: '08:00',
    endTime: '18:00',
    acceptsVisitors: true,
    createdBy: admin.id,
  })
  .returning();
const [closed] = await testDb
  .insert(activities)
  .values({ name: 'English Club', startTime: '14:00', endTime: '16:00', createdBy: admin.id })
  .returning();

// 2026-11-10 is a Tuesday. Indian/Antananarivo is UTC+3. The default schedule has
// 08:00–12:00 and 15:00–18:00 on Tuesday.
const IN_SLOT = '2026-11-10T05:30:00.000Z'; // 08:30
const LATER_IN_SLOT = '2026-11-10T06:30:00.000Z'; // 09:30
const BETWEEN_SLOTS = '2026-11-10T10:00:00.000Z'; // 13:00

async function withServer(run: (api: string) => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.use('/api/checkins', checkinRoutes);
  app.use('/api/visitor-badges', visitorBadgeRoutes);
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
  return { status: response.status, body: await response.json() };
}

async function lastLogId(): Promise<number> {
  const [row] = await testDb
    .select({ max: sql<number>`coalesce(max(${auditLogs.id}), 0)` })
    .from(auditLogs);
  return Number(row.max);
}

async function logsSince(fromId: number, type: string) {
  return testDb
    .select()
    .from(auditLogs)
    .where(and(gt(auditLogs.id, fromId), eq(auditLogs.type, type)))
    .orderBy(asc(auditLogs.id));
}

let labelCount = 0;
/** A new active badge with a unique label. */
async function newBadge(label = `Visitor test ${++labelCount}`) {
  return createVisitorBadge({ label }, admin.actor);
}

/** A check-in of a visitor badge made by the kiosk at the instant `iso`. */
function scanVisitor(visitorBadgeId: number, iso: string, activityId = open.id) {
  return createCheckin(
    { ...signVisitorBadge(visitorBadgeId), activityId, checkOutTime: undefined },
    admin.actor,
    new Date(iso)
  );
}

async function clearCheckins() {
  await testDb.delete(checkins);
}

// --- Migration ----------------------------------------------------------------------------

test('migration: the existing check-ins stay valid and the activities refuse visitors', async () => {
  // The migrations up to 0012 (before #56), in a copy of the folder.
  const folder = await mkdtemp(join(tmpdir(), 'acm-migrations-'));
  try {
    await cp(migrationsFolder, folder, { recursive: true });
    const journalPath = join(folder, 'meta', '_journal.json');
    const journal = JSON.parse(await readFile(journalPath, 'utf8'));
    const full = journal.entries.length;
    journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx <= 12);
    assert.ok(journal.entries.length < full);
    await writeFile(journalPath, JSON.stringify(journal));

    const client = new PGlite();
    const oldDb = drizzle(client);
    await migrate(oldDb, { migrationsFolder: folder });
    await client.exec(`
      insert into users (username, email, password) values ('a', 'a@test.local', 'x');
      insert into members (first_name) values ('Ada');
      insert into activities (name, start_time, end_time, created_by)
        values ('Lab', '08:00', '10:00', 1);
      insert into checkins (registration_number, activity_id) values (1, 1);
    `);

    // The real migrations: the new one runs on the old data.
    await migrate(oldDb, { migrationsFolder });
    const rows = await oldDb.execute(
      sql`select registration_number, visitor_badge_id from checkins`
    );
    assert.deepEqual(rows.rows, [{ registration_number: 1, visitor_badge_id: null }]);
    const activity = await oldDb.execute(sql`select accepts_visitors from activities`);
    assert.deepEqual(activity.rows, [{ accepts_visitors: false }]);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('migration: a check-in has exactly one of a member and a visitor badge', async () => {
  const badge = await newBadge();
  const insert = (values: { registrationNumber: number | null; visitorBadgeId: number | null }) =>
    testDb.insert(checkins).values({ ...values, activityId: open.id });
  await assert.rejects(
    insert({ registrationNumber: member.registrationNumber, visitorBadgeId: badge.id })
  );
  await assert.rejects(insert({ registrationNumber: null, visitorBadgeId: null }));
  await insert({ registrationNumber: null, visitorBadgeId: badge.id });
  await insert({ registrationNumber: member.registrationNumber, visitorBadgeId: null });
  await clearCheckins();
  await deleteVisitorBadge(badge.id, admin.actor);
});

// --- Signatures ---------------------------------------------------------------------------

test('a visitor signature is never valid as a member signature, and the reverse', () => {
  const visitor = signVisitorBadge(5);
  const memberBadge = signQRCode(5);
  assert.notEqual(visitor.signature, memberBadge.signature);
  assert.equal(verifyVisitorBadge(visitor), true);
  assert.equal(verifyQRCode(memberBadge), true);
  assert.equal(verifyVisitorBadge({ visitorBadgeId: 5, signature: memberBadge.signature }), false);
  assert.equal(verifyQRCode({ registrationNumber: 5, signature: visitor.signature }), false);
});

test('the bodies of POST /api/checkins and /verify are a member badge or a visitor badge', () => {
  const visitor = createCheckinSchema.parse({ visitorBadgeId: 3, signature: 's', activityId: 1 });
  assert.deepEqual(visitor, { visitorBadgeId: 3, signature: 's', activityId: 1 });
  // A visitor body has no visit reason: the parse drops it.
  assert.equal(
    'visitReason' in
      createCheckinSchema.parse({
        visitorBadgeId: 3,
        signature: 's',
        activityId: 1,
        visitReason: 'x',
      }),
    false
  );
  assert.deepEqual(
    createCheckinSchema.parse({ registrationNumber: 3, signature: 's', activityId: 1 }),
    { registrationNumber: 3, signature: 's', activityId: 1 }
  );
  // The member body keeps its messages.
  const missing = createCheckinSchema.safeParse({
    registrationNumber: 3,
    signature: '',
    activityId: 1,
  });
  assert.equal(missing.success, false);
  assert.equal(missing.error?.issues[0].message, 'QR code signature is required');
  assert.equal(createCheckinSchema.safeParse({ signature: 's', activityId: 1 }).success, false);
  assert.equal(
    createCheckinSchema.safeParse({ visitorBadgeId: 0, signature: 's', activityId: 1 }).success,
    false
  );
  assert.deepEqual(verifyBadgeSchema.parse({ visitorBadgeId: 3, signature: 's' }), {
    visitorBadgeId: 3,
    signature: 's',
  });
  assert.equal(verifyBadgeSchema.safeParse({ visitorBadgeId: '3', signature: 's' }).success, false);
});

// --- Visitor badges -----------------------------------------------------------------------

test('visitors.badges is on for admin only by default', () => {
  assert.equal(defaultPermissions('admin')['visitors.badges'], true);
  assert.equal(defaultPermissions('intern')['visitors.badges'], false);
  assert.equal(defaultPermissions('volunteer')['visitors.badges'], false);
  assert.equal(defaultPermissions('checkin')['visitors.badges'], false);
});

test('the badge routes need visitors.badges', async () => {
  await withServer(async (api) => {
    for (const user of [intern, volunteer, kiosk]) {
      assert.equal((await call(`${api}/visitor-badges`, user.token)).status, 403);
      assert.equal(
        (await call(`${api}/visitor-badges`, user.token, 'POST', { label: 'Nope' })).status,
        403
      );
      assert.equal((await call(`${api}/visitor-badges/1/qr-code`, user.token)).status, 403);
      assert.equal((await call(`${api}/visitor-badges/1`, user.token, 'DELETE')).status, 403);
    }
    assert.equal((await call(`${api}/visitor-badges`, null)).status, 401);
  });
  const none = await testDb.select().from(visitorBadges).where(eq(visitorBadges.label, 'Nope'));
  assert.equal(none.length, 0);
});

test('create, rename, deactivate and reactivate a badge, with the audit rows', async () => {
  const from = await lastLogId();
  await withServer(async (api) => {
    const created = await call(`${api}/visitor-badges`, admin.token, 'POST', {
      label: '  Visitor 03  ',
    });
    assert.equal(created.status, 201);
    const badge = created.body.data;
    assert.equal(badge.label, 'Visitor 03');
    assert.equal(badge.isActive, true);
    assert.equal(badge.createdBy, admin.id);

    // The label is unique and required.
    const twice = await call(`${api}/visitor-badges`, admin.token, 'POST', { label: 'Visitor 03' });
    assert.equal(twice.status, 409);
    assert.equal(twice.body.message, 'A visitor badge already has this label');
    assert.equal(
      (await call(`${api}/visitor-badges`, admin.token, 'POST', { label: ' ' })).status,
      422
    );
    assert.equal(
      (await call(`${api}/visitor-badges`, admin.token, 'POST', { label: 'x'.repeat(61) })).status,
      422
    );

    const url = `${api}/visitor-badges/${badge.id}`;
    const renamed = await call(url, admin.token, 'PUT', { label: 'Visitor 3' });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.data.label, 'Visitor 3');
    const off = await call(url, admin.token, 'PUT', { isActive: false });
    assert.equal(off.body.data.isActive, false);
    const on = await call(url, admin.token, 'PUT', { isActive: true });
    assert.equal(on.body.data.isActive, true);
    assert.equal((await call(url, admin.token, 'PUT', { isActive: 'no' })).status, 422);
    assert.equal(
      (await call(`${api}/visitor-badges/999999`, admin.token, 'PUT', { isActive: false })).status,
      404
    );

    const [createdLog] = await logsSince(from, 'visitor_badge.created');
    assert.equal(createdLog.entity, 'visitor_badges');
    assert.equal(createdLog.entityId, String(badge.id));
    assert.equal(createdLog.entityLabel, 'Visitor 03');
    assert.equal((createdLog.changes as Record<string, unknown>).label, 'Visitor 03');
    const updates = await logsSince(from, 'visitor_badge.updated');
    assert.deepEqual(
      updates.map((log) => [log.entityLabel, log.changes]),
      [
        ['Visitor 3', { label: { before: 'Visitor 03', after: 'Visitor 3' } }],
        ['Visitor 3', { isActive: { before: true, after: false } }],
        ['Visitor 3', { isActive: { before: false, after: true } }],
      ]
    );
    await deleteVisitorBadge(badge.id, admin.actor);
  });
});

test('the QR code of a badge is its id and its visitor signature', async () => {
  const badge = await newBadge();
  await withServer(async (api) => {
    const qr = await call(`${api}/visitor-badges/${badge.id}/qr-code`, admin.token);
    assert.equal(qr.status, 200);
    assert.deepEqual(qr.body.data, signVisitorBadge(badge.id));
    assert.equal((await call(`${api}/visitor-badges/999999/qr-code`, admin.token)).status, 404);
  });
  await deleteVisitorBadge(badge.id, admin.actor);
});

test('the list is sorted by id, with the last check-in and the number of check-ins', async () => {
  await clearCheckins();
  const first = await newBadge();
  const second = await newBadge();
  await scanVisitor(first.id, IN_SLOT);
  const last = await scanVisitor(first.id, LATER_IN_SLOT);
  await withServer(async (api) => {
    const list = await call(`${api}/visitor-badges`, admin.token);
    assert.equal(list.status, 200);
    const rows = list.body.data.filter((row: { id: number }) =>
      [first.id, second.id].includes(row.id)
    );
    assert.deepEqual(
      rows.map((row: { id: number; checkinCount: number; lastCheckinAt: string | null }) => [
        row.id,
        row.checkinCount,
        row.lastCheckinAt,
      ]),
      [
        [first.id, 2, last.checkInTime.toISOString()],
        [second.id, 0, null],
      ]
    );
    const ids = list.body.data.map((row: { id: number }) => row.id);
    assert.deepEqual(
      ids,
      [...ids].sort((a, b) => a - b)
    );
  });
  await clearCheckins();
  await deleteVisitorBadge(first.id, admin.actor);
  await deleteVisitorBadge(second.id, admin.actor);
});

test('the list gives the number of the next badge, also after the newest badge is deleted', async () => {
  const kept = await newBadge();
  const deleted = await newBadge();
  await deleteVisitorBadge(deleted.id, admin.actor);
  await withServer(async (api) => {
    // The highest id is now the id of `kept`, but the number of `deleted` is not given again.
    const list = await call(`${api}/visitor-badges`, admin.token);
    assert.equal(list.body.nextNumber, deleted.id + 1);
    const created = await call(`${api}/visitor-badges`, admin.token, 'POST', {
      label: 'Visitor next number',
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.data.id, list.body.nextNumber);
    // Reading the list takes no number.
    const again = await call(`${api}/visitor-badges`, admin.token);
    assert.equal(again.body.nextNumber, created.body.data.id + 1);
    await deleteVisitorBadge(created.body.data.id, admin.actor);
  });
  await deleteVisitorBadge(kept.id, admin.actor);
});

test('a badge with a check-in is not deleted: 409, and nothing is deleted', async () => {
  await clearCheckins();
  const badge = await newBadge();
  const checkin = await scanVisitor(badge.id, IN_SLOT);
  const from = await lastLogId();
  await withServer(async (api) => {
    const refused = await call(`${api}/visitor-badges/${badge.id}`, admin.token, 'DELETE');
    assert.equal(refused.status, 409);
    assert.equal(refused.body.message, 'This visitor badge has check-ins');
  });
  await assert.rejects(deleteVisitorBadge(badge.id, admin.actor), {
    message: 'This visitor badge has check-ins',
  });
  assert.equal(
    (await testDb.select().from(visitorBadges).where(eq(visitorBadges.id, badge.id))).length,
    1
  );
  assert.equal((await testDb.select().from(checkins).where(eq(checkins.id, checkin.id))).length, 1);
  assert.equal((await logsSince(from, 'visitor_badge.deleted')).length, 0);

  // A badge whose check-ins are all deleted can be deleted.
  await deleteCheckin(checkin.id, admin.actor);
  await deleteVisitorBadge(badge.id, admin.actor);
  await clearCheckins();
});

test('a badge without a check-in is deleted, its scan is refused, its id is not given again', async () => {
  const badge = await newBadge();
  const from = await lastLogId();
  await withServer(async (api) => {
    const deleted = await call(`${api}/visitor-badges/${badge.id}`, admin.token, 'DELETE');
    assert.equal(deleted.status, 200);
    assert.equal(
      (await call(`${api}/visitor-badges/${badge.id}`, admin.token, 'DELETE')).status,
      404
    );
  });
  const [log] = await logsSince(from, 'visitor_badge.deleted');
  assert.equal(log.entity, 'visitor_badges');
  assert.equal(log.entityId, String(badge.id));
  assert.equal(log.entityLabel, badge.label);
  assert.equal((log.changes as Record<string, unknown>).label, badge.label);
  assert.equal((log.changes as Record<string, unknown>).isActive, true);

  await assert.rejects(scanVisitor(badge.id, IN_SLOT), { message: 'Visitor badge not found' });
  const next = await newBadge();
  assert.ok(next.id > badge.id);
  await deleteVisitorBadge(next.id, admin.actor);
});

// --- Check-in of a visitor ----------------------------------------------------------------

test('POST /api/checkins: each refusal of a visitor badge with its status and message', async () => {
  await clearCheckins();
  const badge = await newBadge();
  const inactive = await newBadge();
  await updateVisitorBadge(inactive.id, { isActive: false }, admin.actor);
  const [stopped] = await testDb
    .insert(activities)
    .values({
      name: 'Stopped',
      startTime: '08:00',
      endTime: '18:00',
      acceptsVisitors: true,
      isActive: false,
      createdBy: admin.id,
    })
    .returning();
  try {
    await withServer(async (api) => {
      const post = (body: Record<string, unknown>) =>
        call(`${api}/checkins`, kiosk.token, 'POST', body);
      const cases: [Record<string, unknown>, number, string][] = [
        [
          { visitorBadgeId: badge.id, signature: 'bad', activityId: open.id },
          400,
          'Invalid QR code signature',
        ],
        [
          // A member signature of the same number.
          {
            visitorBadgeId: badge.id,
            signature: signQRCode(badge.id).signature,
            activityId: open.id,
          },
          400,
          'Invalid QR code signature',
        ],
        [{ ...signVisitorBadge(999999), activityId: open.id }, 404, 'Visitor badge not found'],
        [
          { ...signVisitorBadge(inactive.id), activityId: open.id },
          409,
          'This visitor badge is inactive',
        ],
        [{ ...signVisitorBadge(badge.id), activityId: 999999 }, 404, 'Activity not found'],
        [
          { ...signVisitorBadge(badge.id), activityId: stopped.id },
          409,
          'This activity is inactive',
        ],
        [
          { ...signVisitorBadge(badge.id), activityId: closed.id },
          409,
          'This activity does not accept visitors',
        ],
        [
          // A visitor signature sent as a member badge.
          {
            registrationNumber: member.registrationNumber,
            signature: signVisitorBadge(member.registrationNumber).signature,
            activityId: open.id,
          },
          400,
          'Invalid QR code signature',
        ],
      ];
      for (const [body, status, message] of cases) {
        const response = await post(body);
        assert.equal(response.status, status, JSON.stringify(body));
        assert.equal(response.body.message, message);
      }
    });
    assert.equal((await testDb.select().from(checkins)).length, 0);
  } finally {
    await testDb.delete(activities).where(eq(activities.id, stopped.id));
    await deleteVisitorBadge(badge.id, admin.actor);
    await deleteVisitorBadge(inactive.id, admin.actor);
  }
});

test('a visitor badge follows the leaving time and the schedule rules', async () => {
  await clearCheckins();
  const badge = await newBadge();
  try {
    await assert.rejects(
      createCheckin(
        {
          ...signVisitorBadge(badge.id),
          activityId: open.id,
          checkOutTime: '2026-11-10T05:00:00.000Z',
        },
        admin.actor,
        new Date(IN_SLOT)
      ),
      { message: 'Check-out time must be after check-in time' }
    );
    await assert.rejects(scanVisitor(badge.id, BETWEEN_SLOTS), {
      message: 'Check-in on Tuesday is allowed 08:00–12:00, 15:00–18:00.',
    });
    assert.equal((await testDb.select().from(checkins)).length, 0);
  } finally {
    await deleteVisitorBadge(badge.id, admin.actor);
  }
});

test('two scans of one visitor badge in one slot give two check-ins', async () => {
  await clearCheckins();
  const badge = await newBadge('Visitor 07');
  const first = await scanVisitor(badge.id, IN_SLOT);
  const second = await scanVisitor(badge.id, LATER_IN_SLOT);
  assert.notEqual(first.id, second.id);
  for (const checkin of [first, second]) {
    assert.equal(checkin.registrationNumber, null);
    assert.equal(checkin.visitorBadgeId, badge.id);
    assert.equal(checkin.visitReason, null);
    assert.equal(checkin.Member, null);
    assert.deepEqual(checkin.VisitorBadge, { id: badge.id, label: 'Visitor 07' });
    assert.equal(checkin.Activity.id, open.id);
  }
  // The member branch does not change: one scan per slot, and VisitorBadge null.
  const memberCheckin = await createCheckin(
    { ...signQRCode(member.registrationNumber), activityId: closed.id },
    admin.actor,
    new Date(IN_SLOT)
  );
  assert.equal(memberCheckin.VisitorBadge, null);
  assert.equal(memberCheckin.Member?.registrationNumber, member.registrationNumber);
  await assert.rejects(
    createCheckin(
      { ...signQRCode(member.registrationNumber), activityId: closed.id },
      admin.actor,
      new Date(LATER_IN_SLOT)
    ),
    { message: 'Already scanned for this half day' }
  );
  // The reduced row of the SSE stream accepts a visitor check-in.
  assert.deepEqual(toInRoomItem(first).VisitorBadge, { id: badge.id, label: 'Visitor 07' });
  assert.equal(toInRoomItem(first).Member, null);
  await clearCheckins();
  await deleteVisitorBadge(badge.id, admin.actor);
});

// --- Reads --------------------------------------------------------------------------------

test('reads: history, dashboard and in-room list carry the visitor badge', async () => {
  await clearCheckins();
  const badge = await newBadge('Visitor 11');
  const now = new Date(LATER_IN_SLOT);
  const visitor = await scanVisitor(badge.id, IN_SLOT);
  const memberCheckin = await createCheckin(
    { ...signQRCode(member.registrationNumber), activityId: open.id },
    admin.actor,
    new Date(IN_SLOT)
  );
  try {
    const history = async (query: Record<string, string>) =>
      (await getCheckins(checkinQuerySchema.parse({ ...query, sortBy: 'id', order: 'asc' }))).data;
    const all = await history({});
    assert.deepEqual(
      all.map((row) => [row.id, row.Member?.firstName ?? null, row.VisitorBadge]),
      [
        [visitor.id, null, { id: badge.id, label: 'Visitor 11' }],
        [memberCheckin.id, 'Miora', null],
      ]
    );
    assert.equal(all[0].Activity?.name, 'Open lab');
    assert.deepEqual(
      (await history({ kind: 'visitor' })).map((row) => row.id),
      [visitor.id]
    );
    assert.deepEqual(
      (await history({ kind: 'member' })).map((row) => row.id),
      [memberCheckin.id]
    );
    assert.equal(checkinQuerySchema.safeParse({ kind: 'guest' }).success, false);

    const dashboard = await getDashboardStats(undefined, now);
    assert.equal(dashboard.visitsToday, 2);
    assert.equal(dashboard.inRoom, 2);
    const visitorRow = dashboard.checkins.find((row) => row.id === visitor.id);
    assert.deepEqual(visitorRow?.VisitorBadge, { id: badge.id, label: 'Visitor 11' });
    assert.equal(visitorRow?.Member, null);
    const openToday = dashboard.todayActivities.find((row) => row.id === open.id);
    assert.equal(openToday?.checkinCount, 2);

    for (const full of [true, false]) {
      const inRoom = await getInRoomCheckins({ limit: 20 }, full, now);
      assert.equal(inRoom.pagination.total, 2);
      const [newest, oldest] = inRoom.data.checkins;
      assert.equal(newest.id, memberCheckin.id);
      assert.equal(newest.VisitorBadge, null);
      assert.equal(oldest.id, visitor.id);
      assert.equal(oldest.Member, null);
      assert.deepEqual(oldest.VisitorBadge, { id: badge.id, label: 'Visitor 11' });
    }
  } finally {
    await clearCheckins();
    await deleteVisitorBadge(badge.id, admin.actor);
  }
});

test('delete: the audit label of a visitor check-in is the badge and the activity', async () => {
  await clearCheckins();
  const badge = await newBadge('Visitor 12');
  const checkin = await scanVisitor(badge.id, IN_SLOT);
  const from = await lastLogId();
  await deleteCheckin(checkin.id, admin.actor);
  const [log] = await logsSince(from, 'checkin.deleted');
  assert.equal(log.entityLabel, 'Visitor 12, Open lab');
  assert.equal((log.changes as Record<string, unknown>).visitorBadgeId, badge.id);
  await deleteVisitorBadge(badge.id, admin.actor);
});

test('cascade: deleting an activity deletes its visitor check-ins, with their labels', async () => {
  await clearCheckins();
  const badge = await newBadge('Visitor 13');
  const [temporary] = await testDb
    .insert(activities)
    .values({
      name: 'Fair',
      startTime: '08:00',
      endTime: '18:00',
      acceptsVisitors: true,
      createdBy: admin.id,
    })
    .returning();
  const visitor = await scanVisitor(badge.id, IN_SLOT, temporary.id);
  const memberCheckin = await createCheckin(
    { ...signQRCode(member.registrationNumber), activityId: temporary.id },
    admin.actor,
    new Date(IN_SLOT)
  );
  const from = await lastLogId();
  await deleteActivity(temporary.id, admin.actor);
  const logs = await logsSince(from, 'checkin.cascade_deleted');
  assert.deepEqual(
    logs.map((log) => [Number(log.entityId), log.entityLabel]).sort(),
    [
      [visitor.id, 'Visitor 13, Fair'],
      [memberCheckin.id, 'RAKOTO Miora, Fair'],
    ].sort()
  );
  assert.equal((await testDb.select().from(checkins)).length, 0);
  // Its check-ins are gone: the badge can be deleted.
  await deleteVisitorBadge(badge.id, admin.actor);
});

// --- Verify -------------------------------------------------------------------------------

async function verifyVisitor(visitorBadgeId: number, signature: string, iso: string) {
  const from = await lastLogId();
  const result = await verifyBadge({ visitorBadgeId, signature }, volunteer.actor, new Date(iso));
  const logs = await logsSince(from, 'visitor_badge.verified');
  assert.equal(logs.length, 1);
  const [log] = logs;
  assert.equal(log.entity, 'visitor_badges');
  assert.equal(log.entityId, String(visitorBadgeId));
  assert.deepEqual(log.changes, {
    status: result.status,
    slot: result.slot ? `${result.slot.day}-${result.slot.start}` : null,
    checkinId: result.checkIn?.id ?? null,
  });
  assert.equal(JSON.stringify(log).includes(signature), false);
  assert.equal(result.member, null);
  return { result, log };
}

test('verify: the four statuses of a visitor badge', async () => {
  await clearCheckins();
  const badge = await newBadge('Visitor 21');
  const inactive = await newBadge('Visitor 22');
  await updateVisitorBadge(inactive.id, { isActive: false }, admin.actor);
  const signature = signVisitorBadge(badge.id).signature;
  try {
    // INVALID_BADGE: wrong signature, member signature, unknown badge, inactive badge.
    for (const [id, sig] of [
      [badge.id, 'f00df00d'],
      [badge.id, signQRCode(badge.id).signature],
      [999999, signVisitorBadge(999999).signature],
      [inactive.id, signVisitorBadge(inactive.id).signature],
    ] as const) {
      const { result } = await verifyVisitor(id, sig, IN_SLOT);
      assert.equal(result.status, 'INVALID_BADGE');
      assert.equal(result.visitorBadge, null);
      assert.equal(result.slot, null);
    }
    const unknown = await verifyVisitor(999999, signVisitorBadge(999999).signature, IN_SLOT);
    assert.equal(unknown.log.entityLabel, 'Unknown visitor badge #999999');

    // NO_SLOT.
    const between = await verifyVisitor(badge.id, signature, BETWEEN_SLOTS);
    assert.equal(between.result.status, 'NO_SLOT');
    assert.deepEqual(between.result.visitorBadge, { id: badge.id, label: 'Visitor 21' });

    // NOT_CHECKED_IN.
    const none = await verifyVisitor(badge.id, signature, IN_SLOT);
    assert.equal(none.result.status, 'NOT_CHECKED_IN');
    assert.equal(none.log.entityLabel, 'Visitor 21');

    // CHECKED_IN with the most recent check-in that is still in the room.
    const left = await createCheckin(
      {
        ...signVisitorBadge(badge.id),
        activityId: open.id,
        checkOutTime: '2026-11-10T06:00:00.000Z',
      },
      admin.actor,
      new Date(IN_SLOT)
    );
    const earlier = await scanVisitor(badge.id, '2026-11-10T05:40:00.000Z');
    const latest = await scanVisitor(badge.id, '2026-11-10T05:50:00.000Z');
    const checked = await verifyVisitor(badge.id, signature, '2026-11-10T06:15:00.000Z');
    assert.equal(checked.result.status, 'CHECKED_IN');
    assert.deepEqual(checked.result.checkIn, {
      id: latest.id,
      time: latest.checkInTime,
      activity: 'Open lab',
    });
    assert.deepEqual(checked.result.slot, { day: 'tuesday', start: '08:00', end: '12:00' });
    assert.ok(earlier.id < latest.id);

    // When every check-in of the slot has left the room: NOT_CHECKED_IN.
    await testDb
      .update(checkins)
      .set({ checkOutTime: new Date('2026-11-10T06:10:00.000Z') })
      .where(eq(checkins.visitorBadgeId, badge.id));
    const gone = await verifyVisitor(badge.id, signature, '2026-11-10T06:15:00.000Z');
    assert.equal(gone.result.status, 'NOT_CHECKED_IN');
    assert.ok(left.id);
  } finally {
    await clearCheckins();
    await deleteVisitorBadge(badge.id, admin.actor);
    await deleteVisitorBadge(inactive.id, admin.actor);
  }
});

test('POST /api/checkins/verify accepts the visitor body', async () => {
  const badge = await newBadge('Visitor 23');
  try {
    await withServer(async (api) => {
      const response = await call(
        `${api}/checkins/verify`,
        volunteer.token,
        'POST',
        signVisitorBadge(badge.id)
      );
      assert.equal(response.status, 200);
      assert.deepEqual(response.body.data.visitorBadge, { id: badge.id, label: 'Visitor 23' });
      assert.equal(response.body.data.member, null);
      const member = await call(`${api}/checkins/verify`, volunteer.token, 'POST', {
        visitorBadgeId: 'x',
        signature: 's',
      });
      assert.equal(member.status, 422);
    });
  } finally {
    const [log] = await testDb
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.type, 'visitor_badge.verified'))
      .orderBy(desc(auditLogs.id))
      .limit(1);
    assert.equal(log.entityLabel, 'Visitor 23');
    await deleteVisitorBadge(badge.id, admin.actor);
  }
});

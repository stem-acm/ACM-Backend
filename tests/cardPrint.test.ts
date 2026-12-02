import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { after, before, mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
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
const { markCardsPrintedSchema, memberQuerySchema, updateMemberSchema } = await import(
  '../src/schemas/memberSchema'
);
const { getMemberById, getMembers, markCardsPrinted, updateMember } = await import(
  '../src/services/memberService'
);
const { generateToken } = await import('../src/utils/jwtUtils');
const { default: memberRoutes } = await import('../src/routes/memberRoutes');
process.chdir(originalDirectory);

const { auditLogs, members, users } = schema;

const testDb = drizzle(new PGlite(), { schema });
await migrate(testDb, { migrationsFolder });
for (const method of ['select', 'selectDistinct', 'insert', 'update', 'delete', 'transaction']) {
  const target = testDb as unknown as Record<string, (...args: unknown[]) => unknown>;
  mock.method(db, method as 'select', (...args: unknown[]) => target[method](...args));
}

const [adminRow] = await testDb
  .insert(users)
  .values({ username: 'printer', email: 'printer@test.local', password: 'x', role: 'admin' })
  .returning();
const admin = { id: adminRow.id, username: adminRow.username, role: 'admin' };

type LogRow = typeof auditLogs.$inferSelect;

async function lastLogId(): Promise<number> {
  const [row] = await testDb
    .select({ max: sql<number>`coalesce(max(${auditLogs.id}), 0)` })
    .from(auditLogs);
  return Number(row.max);
}

async function logsSince(fromId: number): Promise<LogRow[]> {
  return testDb.select().from(auditLogs).where(gt(auditLogs.id, fromId)).orderBy(asc(auditLogs.id));
}

async function newMember(firstName: string, lastName: string | null, cardPrintedAt?: Date) {
  const [row] = await testDb
    .insert(members)
    .values({ firstName, lastName, cardPrintedAt: cardPrintedAt ?? null })
    .returning();
  return row;
}

async function stored(id: number) {
  const [row] = await testDb.select().from(members).where(eq(members.registrationNumber, id));
  return row;
}

// --- validation ----------------------------------------------------------------------------

test('updateMemberSchema accepts a null or absent cardPrintedAt and refuses a date', () => {
  assert.equal(updateMemberSchema.parse({ cardPrintedAt: null }).cardPrintedAt, null);
  assert.equal('cardPrintedAt' in updateMemberSchema.parse({ firstName: 'A' }), false);
  assert.equal(
    updateMemberSchema.safeParse({ cardPrintedAt: '2026-12-01T10:00:00.000Z' }).success,
    false
  );
  assert.equal(updateMemberSchema.safeParse({ cardPrintedAt: new Date() }).success, false);
});

test('markCardsPrintedSchema refuses an empty list, non-integers and more than 1000 ids', () => {
  assert.equal(markCardsPrintedSchema.safeParse({ registrationNumbers: [] }).success, false);
  assert.equal(markCardsPrintedSchema.safeParse({ registrationNumbers: [1.5] }).success, false);
  assert.equal(markCardsPrintedSchema.safeParse({ registrationNumbers: ['1'] }).success, false);
  assert.equal(markCardsPrintedSchema.safeParse({ registrationNumbers: [0] }).success, false);
  assert.equal(markCardsPrintedSchema.safeParse({}).success, false);
  const tooMany = Array.from({ length: 1001 }, (_, i) => i + 1);
  assert.equal(markCardsPrintedSchema.safeParse({ registrationNumbers: tooMany }).success, false);
  assert.deepEqual(markCardsPrintedSchema.parse({ registrationNumbers: [3, 1, 3, 1] }), {
    registrationNumbers: [3, 1],
  });
});

// --- service -------------------------------------------------------------------------------

test('markCardsPrinted gives the same date to every member, reprint included', async () => {
  const previous = new Date('2026-01-15T08:00:00.000Z');
  const a = await newMember('Hery', 'Rakoto');
  const b = await newMember('Lova', null);
  const c = await newMember('Fara', 'Rabe', previous);
  const fromId = await lastLogId();

  const result = await markCardsPrinted(
    [c.registrationNumber, a.registrationNumber, b.registrationNumber],
    admin
  );

  assert.deepEqual(result.registrationNumbers, [
    a.registrationNumber,
    b.registrationNumber,
    c.registrationNumber,
  ]);
  for (const member of [a, b, c]) {
    const row = await stored(member.registrationNumber);
    assert.equal(row.cardPrintedAt?.getTime(), result.cardPrintedAt.getTime());
    // Marking a card as printed is not a change of the member data.
    assert.equal(row.updatedAt.getTime(), member.updatedAt.getTime());
  }

  const logs = await logsSince(fromId);
  assert.equal(logs.length, 3);
  for (const log of logs) {
    assert.equal(log.type, 'card_print');
    assert.equal(log.entity, 'members');
    assert.equal(log.actorId, admin.id);
    assert.equal(log.actorUsername, admin.username);
    assert.equal(log.actorRole, 'admin');
  }
  const byId = new Map(logs.map((log) => [log.entityId, log]));
  assert.equal(byId.get(String(a.registrationNumber))?.entityLabel, 'RAKOTO Hery');
  assert.equal(byId.get(String(b.registrationNumber))?.entityLabel, 'Lova');
  assert.equal(byId.get(String(c.registrationNumber))?.entityLabel, 'RABE Fara');
  const after = result.cardPrintedAt.toISOString();
  assert.deepEqual(byId.get(String(a.registrationNumber))?.changes, {
    cardPrintedAt: { before: null, after },
  });
  assert.deepEqual(byId.get(String(c.registrationNumber))?.changes, {
    cardPrintedAt: { before: previous.toISOString(), after },
  });
});

test('markCardsPrinted with an unknown id changes nothing and writes no log', async () => {
  const member = await newMember('Nomena', 'Andria');
  const fromId = await lastLogId();
  await assert.rejects(markCardsPrinted([member.registrationNumber, 999_999], admin), {
    message: 'Members not found: 999999',
  });
  assert.equal((await stored(member.registrationNumber)).cardPrintedAt, null);
  assert.equal((await logsSince(fromId)).length, 0);
});

test('when the log cannot be written, no card is marked as printed', async () => {
  const member = await newMember('Tojo', 'Ravelo');
  await testDb.execute(sql`alter table audit_logs rename to audit_logs_unavailable`);
  try {
    await assert.rejects(markCardsPrinted([member.registrationNumber], admin));
  } finally {
    await testDb.execute(sql`alter table audit_logs_unavailable rename to audit_logs`);
  }
  assert.equal((await stored(member.registrationNumber)).cardPrintedAt, null);
});

test('updateMember with cardPrintedAt null clears the date and logs it in member.updated', async () => {
  const printedAt = new Date('2026-02-01T09:00:00.000Z');
  const printed = await newMember('Mamy', 'Ranaivo', printedAt);
  let fromId = await lastLogId();
  const updated = await updateMember(printed.registrationNumber, { cardPrintedAt: null }, admin);
  assert.equal(updated.cardPrintedAt, null);
  let logs = await logsSince(fromId);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].type, 'member.updated');
  assert.deepEqual(logs[0].changes, {
    cardPrintedAt: { before: printedAt.toISOString(), after: null },
  });

  const notPrinted = await newMember('Soa', 'Ranaivo');
  fromId = await lastLogId();
  await updateMember(notPrinted.registrationNumber, { cardPrintedAt: null }, admin);
  logs = await logsSince(fromId);
  assert.equal(logs.length, 0);
});

test('getMembers and getMemberById return cardPrintedAt', async () => {
  const printedAt = new Date('2026-03-01T10:00:00.000Z');
  const member = await newMember('Zo', 'Readable', printedAt);
  const one = await getMemberById(member.registrationNumber);
  assert.equal(one?.cardPrintedAt?.getTime(), printedAt.getTime());
  const list = await getMembers(memberQuerySchema.parse({ search: 'Readable' }));
  assert.equal(list.data.length, 1);
  assert.equal(list.data[0].cardPrintedAt?.getTime(), printedAt.getTime());
});

// --- routes --------------------------------------------------------------------------------

let server: Server;
let baseUrl: string;

before(() => {
  const app = express();
  app.use(express.json());
  app.use('/api/members', memberRoutes);
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/members`;
});

after(() => {
  server.close();
});

async function tokenFor(username: string, role: 'admin' | 'intern' | 'volunteer') {
  const [user] = await testDb
    .insert(users)
    .values({ username, email: `${username}@test.local`, password: 'x', role })
    .returning();
  return generateToken({ id: user.id, username, email: user.email, role });
}

function postPrints(token: string | null, body: unknown) {
  return fetch(`${baseUrl}/card-prints`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

test('POST /api/members/card-prints marks the cards and checks access and input', async () => {
  const adminToken = await tokenFor('route-admin', 'admin');
  const member = await newMember('Route', 'Member');

  const ok = await postPrints(adminToken, { registrationNumbers: [member.registrationNumber] });
  assert.equal(ok.status, 200);
  const body = (await ok.json()) as {
    success: boolean;
    message: string;
    data: { cardPrintedAt: string; registrationNumbers: number[] };
  };
  assert.equal(body.success, true);
  assert.equal(body.message, 'Cards marked as printed');
  assert.deepEqual(body.data.registrationNumbers, [member.registrationNumber]);
  assert.equal(
    (await stored(member.registrationNumber)).cardPrintedAt?.toISOString(),
    body.data.cardPrintedAt
  );

  const noToken = await postPrints(null, { registrationNumbers: [member.registrationNumber] });
  assert.equal(noToken.status, 401);

  // The volunteer role does not have members.cards by default.
  const volunteerToken = await tokenFor('route-volunteer', 'volunteer');
  const denied = await postPrints(volunteerToken, {
    registrationNumbers: [member.registrationNumber],
  });
  assert.equal(denied.status, 403);

  const empty = await postPrints(adminToken, { registrationNumbers: [] });
  assert.equal(empty.status, 422);

  const unknown = await postPrints(adminToken, { registrationNumbers: [999_998] });
  assert.equal(unknown.status, 404);
});

test('PUT /api/members/:id clears cardPrintedAt from multipart and refuses a date', async () => {
  const adminToken = await tokenFor('route-editor', 'admin');
  const member = await newMember('Put', 'Member', new Date('2026-04-01T10:00:00.000Z'));

  const refused = await fetch(`${baseUrl}/${member.registrationNumber}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ cardPrintedAt: '2026-12-01T10:00:00.000Z' }),
  });
  assert.equal(refused.status, 422);
  assert.notEqual((await stored(member.registrationNumber)).cardPrintedAt, null);

  const form = new FormData();
  form.append('firstName', 'Put');
  form.append('cardPrintedAt', '');
  const cleared = await fetch(`${baseUrl}/${member.registrationNumber}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: form,
  });
  assert.equal(cleared.status, 200);
  assert.equal((await stored(member.registrationNumber)).cardPrintedAt, null);
});

test('POST /api/members does not take a cardPrintedAt from the request', async () => {
  const adminToken = await tokenFor('route-creator', 'admin');
  const form = new FormData();
  form.append('firstName', 'Created');
  form.append('lastName', 'NotPrinted');
  for (const field of [
    'title',
    'gender',
    'birthDate',
    'birthPlace',
    'address',
    'occupation',
    'phoneNumber',
    'studyOrWorkPlace',
    'joinDate',
  ]) {
    form.append(field, '');
  }
  form.append('cardPrintedAt', '2026-12-01T10:00:00.000Z');
  const created = await fetch(baseUrl, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: form,
  });
  assert.equal(created.status, 201);
  const body = (await created.json()) as { data: { registrationNumber: number } };
  assert.equal((await stored(body.data.registrationNumber)).cardPrintedAt, null);
  const [log] = await testDb
    .select()
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.type, 'member.created'),
        eq(auditLogs.entityId, String(body.data.registrationNumber))
      )
    );
  assert.equal((log.changes as Record<string, unknown>).cardPrintedAt, null);
});

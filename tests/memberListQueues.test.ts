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
const { memberCountsQuerySchema, memberQuerySchema } = await import('../src/schemas/memberSchema');
const { getMemberCounts, getMembers } = await import('../src/services/memberService');
const { APP_SETTINGS_ID } = await import('../src/services/appSettingsService');
const { defaultPermissions } = await import('../src/services/accessService');
const { getZoneDayOffset } = await import('../src/utils/checkinUtils');
const { generateToken } = await import('../src/utils/jwtUtils');
const { default: memberRoutes } = await import('../src/routes/memberRoutes');
process.chdir(originalDirectory);

const { activities, appSettings, checkins, members, rolePolicies, users } = schema;

const testDb = drizzle(new PGlite(), { schema });
await migrate(testDb, { migrationsFolder });
for (const method of ['select', 'selectDistinct', 'insert', 'update', 'delete', 'transaction']) {
  const target = testDb as unknown as Record<string, (...args: unknown[]) => unknown>;
  mock.method(db, method as 'select', (...args: unknown[]) => target[method](...args));
}

// 12:00 on 2026-12-09 in Indian/Antananarivo (UTC+3), the default time zone of the app.
const NOW = new Date('2026-12-09T09:00:00Z');

// The card fields of R3 that the members below do not set themselves.
const complete = {
  title: 'Mr' as const,
  profileImage: 'photo.jpg',
  address: 'Lot 1',
  phoneNumber: '0320000000',
  birthDate: '2001-02-03',
  birthPlace: 'Mahajanga',
};
// The comments give the tab of each member and the filter values it matches.
const seed = {
  // print | month, 3m, year | 30d
  aina: {
    ...complete,
    firstName: 'Aina',
    lastName: 'Rabe',
    occupation: 'student' as const,
    studyOrWorkPlace: 'ENI',
    joinDate: '2026-12-01',
    phoneNumber: '0341234567',
  },
  // complete profile, card printed: in no queue | 3m (first day), year | inactive90
  bao: {
    ...complete,
    firstName: 'Bao',
    lastName: 'Rakoto',
    occupation: 'employee' as const,
    studyOrWorkPlace: 'ISPM',
    joinDate: '2026-09-08',
    cardPrintedAt: new Date('2026-11-01T08:00:00Z'),
  },
  // print | year | never
  coco: {
    ...complete,
    firstName: 'Coco',
    lastName: 'Rasoa',
    occupation: 'student' as const,
    studyOrWorkPlace: 'ISPM',
    joinDate: '2026-02-01',
  },
  // complete (no photo) | old (first day) | 30d (first instant)
  dina: {
    ...complete,
    profileImage: null,
    firstName: 'Dina',
    lastName: 'Ravelo',
    occupation: 'entrepreneur' as const,
    studyOrWorkPlace: 'ENI',
    joinDate: '2025-12-08',
  },
  // complete (no title, blank address) | no join date | never
  eric: {
    ...complete,
    firstName: 'Eric',
    lastName: 'Razafy',
    title: null,
    address: '   ',
    occupation: 'unemployed' as const,
    studyOrWorkPlace: null,
    joinDate: null,
  },
  // complete (no last name), card printed | 365 days ago: not old | 31 to 90 days: no value
  faly: {
    ...complete,
    firstName: 'Faly',
    lastName: null,
    occupation: 'student' as const,
    studyOrWorkPlace: 'ENI',
    joinDate: '2025-12-09',
    cardPrintedAt: new Date('2026-11-01T08:00:00Z'),
  },
  // complete (blank first name) | month, 3m, year | never
  gaby: {
    ...complete,
    firstName: '  ',
    lastName: 'Ratsimba',
    occupation: 'employee' as const,
    studyOrWorkPlace: 'ENI',
    joinDate: '2026-12-09',
  },
};
type Name = keyof typeof seed;
const names = Object.keys(seed) as Name[];
const rows = await testDb.insert(members).values(Object.values(seed)).returning();
const id = Object.fromEntries(names.map((name, i) => [name, rows[i].registrationNumber])) as Record<
  Name,
  number
>;
const nameOf = new Map(names.map((name) => [id[name], name]));

const [owner] = await testDb
  .insert(users)
  .values({ username: 'owner', email: 'owner@test.local', password: 'x', role: 'admin' })
  .returning();
const [activity] = await testDb
  .insert(activities)
  .values({ name: 'Open lab', startTime: '08:00', endTime: '17:00', createdBy: owner.id })
  .returning();

const visits: Record<string, string[]> = {
  // The latest check-in is the last visit, whatever the insert order.
  aina: ['2026-12-08T07:00:00Z', '2026-06-01T07:00:00Z'],
  // One second before 2026-09-10 00:00 in Antananarivo, the day 90 days before NOW.
  bao: ['2026-03-01T07:00:00Z', '2026-09-09T20:59:59Z'],
  // 2026-11-09 00:00 in Antananarivo, the day 30 days before NOW.
  dina: ['2026-11-08T21:00:00Z'],
  faly: ['2026-10-01T07:00:00Z'],
};
await testDb.insert(checkins).values(
  Object.entries(visits).flatMap(([name, times]) =>
    times.map((time) => ({
      registrationNumber: id[name as Name],
      activityId: activity.id,
      checkInTime: new Date(time),
    }))
  )
);

async function list(query: Record<string, string>, now = NOW) {
  const result = await getMembers(memberQuerySchema.parse({ limit: '100', ...query }), now);
  return {
    ...result,
    names: result.data.map((m) => nameOf.get(m.registrationNumber) as Name),
  };
}

async function sorted(query: Record<string, string>, now = NOW) {
  return (await list(query, now)).names.sort();
}

function counts(query: Record<string, string> = {}, now = NOW) {
  return getMemberCounts(memberCountsQuerySchema.parse(query), now);
}

// --- schema ------------------------------------------------------------------------------

test('the query schema parses the new params and keeps the tab default', () => {
  const parsed = memberQuerySchema.parse({
    tab: 'print',
    occupations: 'student, employee',
    joined: '3m',
    lastVisit: 'inactive90',
    sortBy: 'lastVisit',
  });
  assert.equal(parsed.tab, 'print');
  assert.deepEqual(parsed.occupations, ['student', 'employee']);
  assert.equal(parsed.joined, '3m');
  assert.equal(parsed.lastVisit, 'inactive90');
  assert.equal(parsed.sortBy, 'lastVisit');
  assert.equal(memberQuerySchema.parse({}).tab, 'all');
  assert.deepEqual(memberQuerySchema.parse({}).occupations, []);
});

test('the query schema refuses an unknown tab, occupation, joined or lastVisit value', () => {
  for (const query of [
    { tab: 'printed' },
    { occupations: 'student,pilot' },
    { joined: 'week' },
    { lastVisit: '90d' },
  ]) {
    assert.equal(memberQuerySchema.safeParse(query).success, false, JSON.stringify(query));
    assert.equal(memberCountsQuerySchema.safeParse(query).success, false, JSON.stringify(query));
  }
});

// --- tabs ----------------------------------------------------------------------------------

test('tab=all returns every member', async () => {
  const result = await list({});
  assert.equal(result.pagination.total, names.length);
  assert.deepEqual([...result.names].sort(), [...names].sort());
});

test('tab=complete returns the profiles with an empty card field', async () => {
  // No photo, no title and blank address, no last name, blank first name.
  assert.deepEqual(await sorted({ tab: 'complete' }), ['dina', 'eric', 'faly', 'gaby']);
});

test('tab=print returns the complete profiles with no printed card', async () => {
  // bao is complete but printed; faly is not printed-eligible because the profile is incomplete.
  assert.deepEqual(await sorted({ tab: 'print' }), ['aina', 'coco']);
});

test('each of the eight empty card fields alone makes a profile incomplete', async () => {
  const fields = [
    { firstName: ' ' },
    { lastName: null },
    { lastName: ' ' },
    { title: null },
    { profileImage: null },
    { profileImage: '' },
    { address: null },
    { address: ' ' },
    { phoneNumber: null },
    { phoneNumber: ' ' },
    { birthDate: null },
    { birthPlace: null },
    { birthPlace: ' ' },
  ];
  for (const field of fields) {
    await testDb.update(members).set(field).where(eq(members.registrationNumber, id.coco));
    try {
      const label = JSON.stringify(field);
      assert.ok((await sorted({ tab: 'complete' })).includes('coco'), label);
      assert.ok(!(await sorted({ tab: 'print' })).includes('coco'), label);
    } finally {
      await testDb
        .update(members)
        .set({ firstName: 'Coco', lastName: 'Rasoa', joinDate: '2026-02-01', ...complete })
        .where(eq(members.registrationNumber, id.coco));
    }
  }
  assert.deepEqual(await sorted({ tab: 'print' }), ['aina', 'coco']);
});

test('an empty join date, occupation or place does not make a profile incomplete', async () => {
  await testDb
    .update(members)
    .set({ joinDate: null, occupation: null, studyOrWorkPlace: null })
    .where(eq(members.registrationNumber, id.coco));
  try {
    assert.ok(!(await sorted({ tab: 'complete' })).includes('coco'));
    assert.ok((await sorted({ tab: 'print' })).includes('coco'));
  } finally {
    await testDb
      .update(members)
      .set({ joinDate: '2026-02-01', occupation: 'student', studyOrWorkPlace: 'ISPM' })
      .where(eq(members.registrationNumber, id.coco));
  }
});

// --- filters -------------------------------------------------------------------------------

test('occupations: one value, and OR between several values', async () => {
  assert.deepEqual(await sorted({ occupations: 'student' }), ['aina', 'coco', 'faly']);
  assert.deepEqual(await sorted({ occupations: 'unemployed' }), ['eric']);
  assert.deepEqual(await sorted({ occupations: 'employee' }), ['bao', 'gaby']);
  assert.deepEqual(await sorted({ occupations: 'entrepreneur' }), ['dina']);
  assert.deepEqual(await sorted({ occupations: 'unemployed,entrepreneur' }), ['dina', 'eric']);
});

test('joined: month, 3m, year and old, read on the day of the app time zone', async () => {
  assert.deepEqual(await sorted({ joined: 'month' }), ['aina', 'gaby']);
  // bao joined 92 days before NOW: the first day of the range.
  assert.deepEqual(await sorted({ joined: '3m' }), ['aina', 'bao', 'gaby']);
  assert.deepEqual(await sorted({ joined: 'year' }), ['aina', 'bao', 'coco', 'gaby']);
  // dina joined 366 days ago. faly joined 365 days ago: not "more than 365 days".
  assert.deepEqual(await sorted({ joined: 'old' }), ['dina']);
  assert.equal(getZoneDayOffset(NOW, -92, 'Indian/Antananarivo').date, '2026-09-08');
  assert.equal(getZoneDayOffset(NOW, -365, 'Indian/Antananarivo').date, '2025-12-09');
});

test('joined: a member with no join date matches no value', async () => {
  for (const joined of ['month', '3m', 'year', 'old']) {
    assert.ok(!(await sorted({ joined })).includes('eric'), joined);
  }
});

test('joined uses the time zone of the app for the current month', async () => {
  // 2026-12-01 01:00 in Antananarivo, 2026-11-30 22:00 in UTC.
  const edge = new Date('2026-11-30T22:00:00Z');
  assert.deepEqual(await sorted({ joined: 'month' }, edge), ['aina', 'gaby']);
  await testDb
    .update(appSettings)
    .set({ timezone: 'UTC' })
    .where(eq(appSettings.id, APP_SETTINGS_ID));
  try {
    assert.deepEqual(await sorted({ joined: 'month' }, edge), []);
  } finally {
    await testDb
      .update(appSettings)
      .set({ timezone: 'Indian/Antananarivo' })
      .where(eq(appSettings.id, APP_SETTINGS_ID));
  }
});

test('lastVisit: 30d, inactive90 and never, from the latest check-in', async () => {
  // dina came at the first instant of the day 30 days ago.
  assert.deepEqual(await sorted({ lastVisit: '30d' }), ['aina', 'dina']);
  // bao came one second before the day 90 days ago. faly came 69 days ago: no value.
  assert.deepEqual(await sorted({ lastVisit: 'inactive90' }), ['bao']);
  assert.deepEqual(await sorted({ lastVisit: 'never' }), ['coco', 'eric', 'gaby']);
});

test('the tab, the search and the filters combine with AND, for the rows and the total', async () => {
  const two = await list({ occupations: 'student,employee', studyPlaces: 'ENI', joined: 'month' });
  assert.deepEqual([...two.names].sort(), ['aina', 'gaby']);
  assert.equal(two.pagination.total, 2);

  const one = await list({
    tab: 'print',
    occupations: 'student,employee',
    studyPlaces: 'ENI,ISPM',
    joined: 'year',
    lastVisit: 'never',
    search: 'ras',
  });
  assert.deepEqual(one.names, ['coco']);
  assert.equal(one.pagination.total, 1);

  const none = await list({ tab: 'print', lastVisit: 'inactive90' });
  assert.deepEqual(none.names, []);
  assert.equal(none.pagination.total, 0);

  const paged = await list({ tab: 'complete', limit: '3' });
  assert.equal(paged.data.length, 3);
  assert.equal(paged.pagination.total, 4);
  assert.equal(paged.pagination.hasMore, true);
});

// --- search --------------------------------------------------------------------------------

test('the search matches the phone number', async () => {
  assert.deepEqual(await sorted({ search: '0341234567' }), ['aina']);
  assert.deepEqual(await sorted({ search: '12345' }), ['aina']);
  // Each word can match another field.
  assert.deepEqual(await sorted({ search: 'rabe 034' }), ['aina']);
  assert.deepEqual(await sorted({ search: 'rakoto 034' }), []);
});

// --- lastVisit field and sort --------------------------------------------------------------

test('each row has the lastVisit of the member, or null', async () => {
  const result = await list({});
  const lastVisit = Object.fromEntries(
    result.data.map((m) => [nameOf.get(m.registrationNumber), m.lastVisit])
  );
  assert.deepEqual(lastVisit, {
    aina: new Date('2026-12-08T07:00:00Z'),
    bao: new Date('2026-09-09T20:59:59Z'),
    coco: null,
    dina: new Date('2026-11-08T21:00:00Z'),
    eric: null,
    faly: new Date('2026-10-01T07:00:00Z'),
    gaby: null,
  });
  // The other member fields stay.
  const aina = result.data.find((m) => m.registrationNumber === id.aina);
  assert.equal(aina?.firstName, 'Aina');
  assert.equal(aina?.phoneNumber, '0341234567');
});

test('sortBy=lastVisit puts the members with no visit last in the two directions', async () => {
  const desc = await list({ sortBy: 'lastVisit', order: 'desc' });
  assert.deepEqual(desc.names, ['aina', 'dina', 'faly', 'bao', 'gaby', 'eric', 'coco']);
  const asc = await list({ sortBy: 'lastVisit', order: 'asc' });
  assert.deepEqual(asc.names, ['bao', 'faly', 'dina', 'aina', 'coco', 'eric', 'gaby']);
});

test('sortBy=joinDate puts the members with no join date last in the two directions', async () => {
  const asc = await list({ sortBy: 'joinDate', order: 'asc' });
  assert.deepEqual(asc.names, ['dina', 'faly', 'coco', 'bao', 'aina', 'gaby', 'eric']);
  const desc = await list({ sortBy: 'joinDate', order: 'desc' });
  assert.deepEqual(desc.names, ['gaby', 'aina', 'bao', 'coco', 'faly', 'dina', 'eric']);
});

test('sortBy=lastVisit gives stable offset pages', async () => {
  for (const order of ['asc', 'desc']) {
    const first = await list({ sortBy: 'lastVisit', order, offset: '0', limit: '4' });
    const second = await list({ sortBy: 'lastVisit', order, offset: '4', limit: '4' });
    assert.deepEqual([...first.names, ...second.names].sort(), [...names].sort(), order);
  }
});

// --- counts --------------------------------------------------------------------------------

test('counts with no filter: every group counts the members of the tab All', async () => {
  assert.deepEqual(await counts(), {
    tabs: { all: 7, print: 2, complete: 4 },
    occupations: { student: 3, unemployed: 1, employee: 2, entrepreneur: 1 },
    studyPlaces: { ENI: 4, ISPM: 2 },
    joined: { month: 2, '3m': 3, year: 4, old: 1 },
    lastVisit: { '30d': 2, inactive90: 1, never: 3 },
  });
});

test('counts: the option counts follow the current tab', async () => {
  assert.deepEqual(await counts({ tab: 'complete' }), {
    tabs: { all: 7, print: 2, complete: 4 },
    occupations: { student: 1, unemployed: 1, employee: 1, entrepreneur: 1 },
    studyPlaces: { ENI: 3, ISPM: 0 },
    joined: { month: 1, '3m': 1, year: 1, old: 1 },
    lastVisit: { '30d': 1, inactive90: 0, never: 2 },
  });
});

test('counts: tabs use all the filters, each group leaves its own filter out', async () => {
  assert.deepEqual(await counts({ tab: 'print', occupations: 'student', lastVisit: 'never' }), {
    // student and never came: coco only.
    tabs: { all: 1, print: 1, complete: 0 },
    // print and never came, any occupation: coco.
    occupations: { student: 1, unemployed: 0, employee: 0, entrepreneur: 0 },
    studyPlaces: { ENI: 0, ISPM: 1 },
    joined: { month: 0, '3m': 0, year: 1, old: 0 },
    // print and student, any last visit: aina and coco.
    lastVisit: { '30d': 1, inactive90: 0, never: 1 },
  });
});

test('counts: the search and the place filter apply to the other groups', async () => {
  const result = await counts({ studyPlaces: 'ENI', joined: 'month', search: 'ra' });
  // "ra" matches aina (Rabe), bao, coco, dina, eric and gaby by the last name.
  assert.deepEqual(result.tabs, { all: 2, print: 1, complete: 1 });
  assert.deepEqual(result.occupations, {
    student: 1,
    unemployed: 0,
    employee: 1,
    entrepreneur: 0,
  });
  // The place group leaves the place filter out: joined this month, any place.
  assert.deepEqual(result.studyPlaces, { ENI: 2, ISPM: 0 });
  // The joined group leaves the joined filter out: ENI members that match "ra".
  assert.deepEqual(result.joined, { month: 2, '3m': 2, year: 2, old: 1 });
  assert.deepEqual(result.lastVisit, { '30d': 1, inactive90: 0, never: 1 });
});

test('counts: each option count is the total of the list with that option', async () => {
  const base = { tab: 'complete', search: 'r' };
  const result = await counts(base);
  for (const [group, options] of Object.entries(result)) {
    if (group === 'tabs') continue;
    for (const [option, count] of Object.entries(options)) {
      const listed = await list({ ...base, [group]: option });
      assert.equal(listed.pagination.total, count, `${group}=${option}`);
    }
  }
  for (const [tab, count] of Object.entries(result.tabs)) {
    assert.equal((await list({ ...base, tab })).pagination.total, count, `tab=${tab}`);
  }
});

// --- index ---------------------------------------------------------------------------------

test('the migration creates the index on checkins (registration_number, check_in_time)', async () => {
  const result = await testDb.execute<{ indexdef: string }>(
    sql`select indexdef from pg_indexes where tablename = 'checkins' and indexname = 'checkins_registration_number_check_in_time_idx'`
  );
  assert.equal(result.rows.length, 1);
  assert.match(result.rows[0].indexdef, /\(registration_number, check_in_time\)/);
});

// --- routes --------------------------------------------------------------------------------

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

async function get(path: string, token: string) {
  const response = await fetch(`${baseUrl}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

test('GET /api/members returns lastVisit as an ISO date-time or null and applies the tab', async () => {
  const token = await tokenFor('queue-admin', 'admin');
  const { status, body } = await get('?tab=print&sortBy=name&order=asc', token);
  assert.equal(status, 200);
  const data = body.data as { registrationNumber: number; lastVisit: string | null }[];
  assert.deepEqual(
    data.map((m) => [nameOf.get(m.registrationNumber), m.lastVisit]),
    [
      ['aina', '2026-12-08T07:00:00.000Z'],
      ['coco', null],
    ]
  );
  assert.equal((body.pagination as { total: number }).total, 2);
});

test('GET /api/members refuses an unknown occupation with 400', async () => {
  const token = await tokenFor('queue-admin-2', 'admin');
  assert.equal((await get('?occupations=student,pilot', token)).status, 400);
  assert.equal((await get('/counts?occupations=pilot', token)).status, 400);
});

test('GET /api/members/counts returns the counts and is not read as /:id', async () => {
  const token = await tokenFor('queue-admin-3', 'admin');
  const { status, body } = await get('/counts?tab=print&occupations=student', token);
  assert.equal(status, 200);
  const data = body.data as Awaited<ReturnType<typeof getMemberCounts>>;
  assert.deepEqual(Object.keys(data).sort(), [
    'joined',
    'lastVisit',
    'occupations',
    'studyPlaces',
    'tabs',
  ]);
  // The route uses the server clock: only the counts that do not depend on dates are fixed.
  assert.deepEqual(data.tabs, { all: 3, print: 2, complete: 1 });
  assert.deepEqual(data.occupations, { student: 2, unemployed: 0, employee: 0, entrepreneur: 0 });
  assert.deepEqual(data.studyPlaces, { ENI: 1, ISPM: 1 });
  assert.deepEqual(Object.keys(data.joined), ['month', '3m', 'year', 'old']);
  assert.deepEqual(Object.keys(data.lastVisit), ['30d', 'inactive90', 'never']);
});

test('GET /api/members/counts returns 401 with no token and 403 without members.view', async () => {
  const anonymous = await fetch(`${baseUrl}/counts`);
  assert.equal(anonymous.status, 401);

  const internPolicy = {
    active: true,
    permissions: { ...defaultPermissions('intern'), 'members.view': false },
  };
  await testDb
    .insert(rolePolicies)
    .values({ role: 'intern', ...internPolicy })
    .onConflictDoUpdate({ target: rolePolicies.role, set: internPolicy });
  const internToken = await tokenFor('queue-intern', 'intern');
  assert.equal((await get('/counts', internToken)).status, 403);
  assert.equal((await get('?tab=print', internToken)).status, 403);
});

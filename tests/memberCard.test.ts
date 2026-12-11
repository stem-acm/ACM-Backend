import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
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
const { getQRCodeData } = await import('../src/services/memberService');
const { verifyQRCode } = await import('../src/utils/qrUtils');
const { generateToken } = await import('../src/utils/jwtUtils');
const { default: authRoutes } = await import('../src/routes/authRoutes');
process.chdir(originalDirectory);

const { members, users } = schema;

const testDb = drizzle(new PGlite(), { schema });
await migrate(testDb, { migrationsFolder });
for (const method of ['select', 'selectDistinct', 'insert', 'update', 'delete', 'transaction']) {
  const target = testDb as unknown as Record<string, (...args: unknown[]) => unknown>;
  mock.method(db, method as 'select', (...args: unknown[]) => target[method](...args));
}

const [member] = await testDb
  .insert(members)
  .values({
    firstName: 'Miora',
    lastName: 'Rakoto',
    joinDate: '2025-03-12',
    address: 'Lot II A 12',
    phoneNumber: '+261 34 00 000 00',
    profileImage: 'members/3f1c2a.jpg',
  })
  .returning();
const [bare] = await testDb.insert(members).values({ firstName: 'Hery' }).returning();

async function newUser(username: string, role: string, memberId: number | null) {
  const [row] = await testDb
    .insert(users)
    .values({ username, email: `${username}@test.local`, password: 'x', role, memberId })
    .returning();
  return {
    id: row.id,
    token: generateToken({ id: row.id, username: row.username, email: row.email }),
  };
}

// A volunteer has no `members.cards` permission: the route needs authentication only.
const linked = await newUser('miora', 'volunteer', member.registrationNumber);
const linkedBare = await newUser('hery', 'volunteer', bare.registrationNumber);
const unlinked = await newUser('soa', 'volunteer', null);

async function withServer(run: (baseUrl: string) => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function call(url: string, token: string | null) {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(url, { headers });
  const json = response.headers.get('content-type')?.includes('application/json');
  return { status: response.status, body: json ? await response.json() : null };
}

test('GET /api/auth/card: a linked account gets its member and the QR code of its card', async () => {
  await withServer(async (api) => {
    const response = await call(`${api}/auth/card`, linked.token);
    assert.equal(response.status, 200);
    const qr = getQRCodeData(member.registrationNumber);
    assert.deepEqual(response.body, {
      success: true,
      message: 'Member card',
      data: {
        member: {
          registrationNumber: member.registrationNumber,
          firstName: 'Miora',
          lastName: 'Rakoto',
          joinDate: '2025-03-12',
          photoUrl: '/uploads/members/3f1c2a.jpg',
        },
        qr: { registrationNumber: member.registrationNumber, signature: qr.signature },
      },
    });
    assert.match(response.body.data.qr.signature, /^[0-9a-f]{64}$/);
    // The kiosk accepts this QR code.
    assert.equal(verifyQRCode(response.body.data.qr), true);
  });
});

test('GET /api/auth/card: no join date, last name or photo gives null', async () => {
  await withServer(async (api) => {
    const response = await call(`${api}/auth/card`, linkedBare.token);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.data.member, {
      registrationNumber: bare.registrationNumber,
      firstName: 'Hery',
      lastName: null,
      joinDate: null,
      photoUrl: null,
    });
    assert.equal(response.body.data.qr.registrationNumber, bare.registrationNumber);
  });
});

test('GET /api/auth/card: the member comes from the account only, not from a parameter', async () => {
  await withServer(async (api) => {
    const other = bare.registrationNumber;
    for (const path of [`card?registrationNumber=${other}`, `card?memberId=${other}`]) {
      const response = await call(`${api}/auth/${path}`, linked.token);
      assert.equal(response.status, 200);
      assert.equal(response.body.data.member.registrationNumber, member.registrationNumber);
      assert.equal(response.body.data.qr.registrationNumber, member.registrationNumber);
    }
  });
});

test('GET /api/auth/card: an account with no linked member gets 404 NO_LINKED_MEMBER', async () => {
  await withServer(async (api) => {
    const response = await call(`${api}/auth/card`, unlinked.token);
    assert.equal(response.status, 404);
    assert.deepEqual(response.body, {
      success: false,
      message: 'No member linked to this account',
      code: 'NO_LINKED_MEMBER',
      data: null,
    });
  });
});

test('GET /api/auth/card: without a token the answer is 401', async () => {
  await withServer(async (api) => {
    const response = await call(`${api}/auth/card`, null);
    assert.equal(response.status, 401);
    assert.equal(response.body.success, false);
    assert.equal(response.body.data, null);
  });
});

// Last: it removes a link.
test('GET /api/auth/card: after the link is removed the answer is 404', async () => {
  await testDb.update(users).set({ memberId: null }).where(eq(users.id, linked.id));
  await withServer(async (api) => {
    const response = await call(`${api}/auth/card`, linked.token);
    assert.equal(response.status, 404);
    assert.equal(response.body.code, 'NO_LINKED_MEMBER');
  });
});

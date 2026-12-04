import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { after, before, test } from 'node:test';
import express from 'express';

// Load the configuration outside the project, so that a local `.env` file does not change it.
const originalDirectory = process.cwd();
process.chdir(tmpdir());
process.env.DATABASE_URL = 'postgres://test:test@localhost:5432/test';
process.env.JWT_SECRET = 'test-secret';
process.env.QR_SECRET = 'test-secret';
const { loginRateLimiter } = await import('../src/middlewares/rateLimiter');
process.chdir(originalDirectory);

// A login route that accepts the password "good" and refuses all the others.
const app = express();
app.use(express.json());
app.post('/login', loginRateLimiter, (req, res) => {
  res.status(req.body.password === 'good' ? 200 : 401).json({});
});

let server: Server;
let baseUrl: string;
before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

async function login(username: string, password: string): Promise<number> {
  const response = await fetch(`${baseUrl}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  return response.status;
}

test('failed logins of one account do not block the other accounts on the same IP', async () => {
  for (let i = 0; i < 5; i++) assert.equal(await login('blocked', 'bad'), 401);
  assert.equal(await login('blocked', 'good'), 429);
  assert.equal(await login('BLOCKED', 'good'), 429);
  assert.equal(await login('other', 'good'), 200);
});

test('logins that succeed do not count toward the limit', async () => {
  for (let i = 0; i < 8; i++) assert.equal(await login('frequent', 'good'), 200);
  assert.equal(await login('frequent', 'bad'), 401);
});

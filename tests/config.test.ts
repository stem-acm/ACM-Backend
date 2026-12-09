import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test } from 'node:test';

// Load the configuration outside the project, so that a local `.env` file does not change it.
const originalDirectory = process.cwd();
process.chdir(tmpdir());
process.env.DATABASE_URL = 'postgres://test:test@localhost:5432/test';
process.env.JWT_SECRET = 'test-secret';
process.env.QR_SECRET = 'test-secret';
const { loadConfig } = await import('../src/config/index');
process.chdir(originalDirectory);

const requiredEnv = {
  DATABASE_URL: 'postgres://test:test@localhost:5432/test',
  JWT_SECRET: 'test-secret',
};

test('numeric environment values given as strings are parsed to numbers', () => {
  const config = loadConfig({
    ...requiredEnv,
    PORT: '5002',
    UPLOAD_MAX_SIZE: '1048576',
    MAX_REQUEST_LIMIT: '250',
  });

  assert.equal(config.port, 5002);
  assert.equal(config.upload.maxSize, 1048576);
  assert.equal(config.rateLimit.max, 250);
});

test('unset numeric environment values fall back to their defaults', () => {
  const config = loadConfig(requiredEnv);

  assert.equal(config.port, 3000);
  assert.equal(config.upload.maxSize, 5242880);
  assert.equal(config.rateLimit.max, 1000);
});

test('a request limit that is not a positive integer is refused', () => {
  for (const value of ['abc', '0', '-5']) {
    assert.throws(
      () => loadConfig({ ...requiredEnv, MAX_REQUEST_LIMIT: value }),
      /rateLimit\.max/,
      `MAX_REQUEST_LIMIT=${value} should be refused`
    );
  }
});

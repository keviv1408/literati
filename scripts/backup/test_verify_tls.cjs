'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const { _databaseClient } = require('./verify.cjs');

const caFile = require.resolve('../../backend/src/db/prod-ca-2021.crt');
const ca = readFileSync(caFile, 'utf8');
const pooler = 'fixture.pooler.supabase.com';

test('pg uses the bundled CA and hostname verification for hosted Supabase connections', () => {
  for (const host of [pooler, 'db.fixture.supabase.co']) {
    for (const query of ['', 'sslmode=disable', 'ssl=0', 'uselibpqcompat=true&sslmode=verify-ca&sslrootcert=/missing']) {
      const uri = `postgres://postgres.fixture:one%40two@${host}:5432/drill?${query}`;
      const client = _databaseClient({ PGDATABASE: uri, PGSSLROOTCERT: '/missing' });
      const params = client.connectionParameters;
      assert.equal(params.host, host);
      assert.equal(params.user, 'postgres.fixture');
      assert.equal(params.password, 'one@two');
      assert.equal(params.database, 'drill');
      assert.deepEqual(client.connection.ssl, { rejectUnauthorized: true, ca });
    }
  }
});

test('plain PGHOST uses the same TLS rules and other TCP hosts use their configured CA', () => {
  const hosted = _databaseClient({ PGHOST: pooler, PGDATABASE: 'drill' });
  assert.equal(hosted.connectionParameters.host, pooler);
  assert.deepEqual(hosted.connection.ssl, { rejectUnauthorized: true, ca });
  const other = 'example.invalid';
  const url = `postgres://${other}/drill?sslmode=disable`;
  assert.deepEqual(_databaseClient({ PGDATABASE: url }).connection.ssl, { rejectUnauthorized: true });
  assert.deepEqual(_databaseClient({ PGDATABASE: url, PGSSLROOTCERT: caFile }).connection.ssl, { rejectUnauthorized: true, ca });
});

test('DSN query options cannot redirect credentials or change the port', () => {
  for (const query of ['host=localhost', 'host=%2Ftmp', 'hostaddr=127.0.0.1', 'port=5433']) {
    assert.throws(() => _databaseClient({ PGDATABASE: `postgres://${pooler}/drill?${query}` }), /host override/);
  }
  assert.throws(() => _databaseClient({ PGDATABASE: 'postgres:///drill?host=%2Ftmp&host=example.invalid' }), /host override/);
});

test('pg connects to the disposable loopback host or Unix socket without requiring TLS', () => {
  for (const [uri, host] of [
    ['postgres://127.0.0.1:55772/drill?sslmode=disable', '127.0.0.1'],
    ['postgres://[::1]:55772/drill?sslmode=disable', '::1'],
    ['postgres:///drill?host=%2Ftmp&port=55772&sslmode=disable', '/tmp'],
  ]) {
    const client = _databaseClient({ PGDATABASE: uri });
    assert.equal(client.connectionParameters.host, host);
    assert.equal(client.connectionParameters.port, 55772);
    assert.equal(client.connection.ssl, false);
  }
});

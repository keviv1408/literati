'use strict';

const request = require('supertest');
const app = require('../index');

const originalTrustProxy = app.get('trust proxy');
let now = Date.now();
let info;

beforeAll(() => app.set('trust proxy', 'loopback'));
afterAll(() => app.set('trust proxy', originalTrustProxy));

beforeEach(() => {
  now += 60_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  info = jest.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

it.each([
  ['matches at the socket', '127.0.0.1', undefined, 0, true],
  ['matches the selected hop', '192.0.2.1', '::ffff:c000:201', 1, true],
  ['matches a hop beyond the selected one', '2001:db8::1', '2001:0db8:0:0::1, 192.0.2.1', 2, false],
  ['has no matching hop', '192.0.2.2', '192.0.2.1', 'no-match', false],
  ['has duplicate matches', '192.0.2.1', '192.0.2.1, ::ffff:192.0.2.1', 'ambiguous', true],
  ['has no edge header', undefined, '192.0.2.1', 'indeterminate', null],
  ['has multiple edge values', '192.0.2.1, 192.0.2.2', '192.0.2.1', 'indeterminate', null],
  ['has a malformed hop', '192.0.2.1', 'private-text, 192.0.2.1', 'indeterminate', null],
  ['has an empty hop', '192.0.2.1', '192.0.2.1,,192.0.2.2', 'indeterminate', null],
  ['exceeds the sample size', '192.0.2.1', '192.0.2.1,'.repeat(120), 'indeterminate', null],
])('%s', async (_case, edge, forwarded, edgeHop, expressMatches) => {
  const health = request(app).get('/health?token=private').set('Authorization', 'Bearer private');
  if (edge !== undefined) health.set('CF-Connecting-IP', edge);
  if (forwarded !== undefined) health.set('X-Forwarded-For', forwarded);

  const res = await health.expect(200);
  expect(res.body).toEqual({ status: 'ok', timestamp: expect.any(String) });
  expect(info.mock.calls).toEqual([['[health-proxy]', { edgeHop, expressMatches }]]);
});

it('logs at most once per minute for requests with and without the edge header', async () => {
  const external = () => request(app).get('/health').set('CF-Connecting-IP', '127.0.0.1');
  const internal = () => request(app).get('/health');
  await internal().expect(200);
  await external().expect(200);
  now += 59_999;
  await internal().expect(200);
  await external().expect(200);
  expect(info).toHaveBeenCalledTimes(2);
  now++;
  await external().expect(200);
  await internal().expect(200);
  expect(info).toHaveBeenCalledTimes(4);
});

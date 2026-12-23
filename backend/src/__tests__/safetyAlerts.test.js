'use strict';

const { alertStatus, sendDueAlert } = require('../safety/alerts');

const FROM = 'Literati <alerts@literationline.example>';
const MINUTE = 60_000;
const SECRETS = ['Beatrix Typed', '22222222-2222-4222-8222-222222222222', 'They kept on shouting'];
const ENV = { RESEND_API_KEY: 're_test', SAFETY_ALERT_FROM: FROM, FRONTEND_URL: 'https://cards.example.org/' };

let db, now, before;

/** Reports and the alert row, with the rules of claim_report_alert and finish_report_alert. */
function _database() {
  const saved = { reports: [], alert: { last_attempt_at: null, last_sent_at: null, last_error: null }, calls: [], failing: new Set() };
  const functions = {
    claim_report_alert() {
      const { alert, reports } = saved;
      if (now - (alert.last_attempt_at ?? -Infinity) < 15 * MINUTE || !reports.some(({ at }) => at > (alert.last_sent_at ?? -Infinity))) return 0;
      alert.last_attempt_at = now;
      return reports.length;
    },
    finish_report_alert({ p_error: error }) {
      saved.alert.last_error = error;
      if (error === null) saved.alert.last_sent_at = saved.alert.last_attempt_at;
      return null;
    },
  };
  const _reply = (name, run) => {
    const reply = Promise.resolve().then(() => {
      saved.calls.push(name);
      return saved.failing.has(name) ? { data: null, error: new Error(`${name} is down`) } : { data: run(), error: null };
    });
    return Object.assign(reply, { abortSignal: () => reply });
  };
  saved.rpc = (name, args) => _reply(name, () => functions[name](args));
  saved.from = table => ({ select: () => _reply(table, () => [{ last_error: saved.alert.last_error }]) });
  return saved;
}

function _addReport() {
  db.reports.push({ at: now, name: SECRETS[0], playerId: SECRETS[1], note: SECRETS[2] });
}

const _answer = (status, body) => new Response(JSON.stringify(body), { status });
const _emails = () => fetch.mock.calls.map(([, { body }]) => JSON.parse(body));

beforeEach(() => {
  before = { ...process.env };
  Object.assign(process.env, ENV);
  now = Date.parse('2026-12-23T12:00:00Z');
  db = _database();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(global, 'fetch').mockImplementation(async () => _answer(200, { id: 'email' }));
});

afterEach(() => {
  for (const name of Object.keys(ENV)) {
    if (name in before) process.env[name] = before[name];
    else delete process.env[name];
  }
  jest.restoreAllMocks();
});

it('sends the count and the link, and nothing about the players', async () => {
  _addReport();
  _addReport();
  await sendDueAlert(db);
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, { method, headers, signal }] = fetch.mock.calls[0];
  expect([url, method, headers]).toEqual(['https://api.resend.com/emails', 'POST', {
    Authorization: 'Bearer re_test', 'Content-Type': 'application/json', 'User-Agent': 'literati',
  }]);
  expect(signal).toBeInstanceOf(AbortSignal);
  expect(_emails()).toEqual([{
    from: FROM, to: ['literati.support@gmail.com'], subject: '2 reports are waiting',
    text: '2 reports are waiting.\n\nhttps://cards.example.org/moderation',
  }]);
  for (const secret of SECRETS) expect(fetch.mock.calls[0][1].body).not.toContain(secret);
});

it('says "1 report is waiting"', async () => {
  _addReport();
  await sendDueAlert(db);
  expect(_emails()[0].text).toMatch(/^1 report is waiting\.\n/);
});

it('sends one email for two reports a minute apart, and tells of the second with the next one', async () => {
  _addReport();
  await sendDueAlert(db);
  now += MINUTE;
  _addReport();
  await sendDueAlert(db);
  now += 13 * MINUTE;
  await sendDueAlert(db);
  expect(fetch).toHaveBeenCalledTimes(1);
  now += MINUTE;
  await sendDueAlert(db);
  expect(_emails().map(({ subject }) => subject)).toEqual(['1 report is waiting', '2 reports are waiting']);
  now += 60 * MINUTE;
  await sendDueAlert(db);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each([
  ['an answer that is not OK', async () => _answer(403, { name: 'validation_error', message: 'The domain is not verified' }), /403.*The domain is not verified/],
  ['no answer', async () => { throw new TypeError('fetch failed'); }, /^fetch failed$/],
])('keeps %s as the last error, and tries again after 15 minutes', async (_name, reply, error) => {
  fetch.mockImplementationOnce(reply);
  _addReport();
  await sendDueAlert(db);
  expect(await alertStatus(db)).toEqual({ configured: true, lastError: expect.stringMatching(error) });
  expect(JSON.stringify(console.error.mock.calls)).not.toContain(ENV.RESEND_API_KEY);
  now += 15 * MINUTE;
  await sendDueAlert(db);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(await alertStatus(db)).toEqual({ configured: true, lastError: null });
});

it.each(['RESEND_API_KEY', 'SAFETY_ALERT_FROM'])('without %s it asks the database for nothing', async (name) => {
  delete process.env[name];
  _addReport();
  await sendDueAlert(db);
  expect(db.calls).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
  expect(await alertStatus(db)).toEqual({ configured: false, lastError: null });
});

it.each(['claim_report_alert', 'finish_report_alert'])('never fails when %s does', async (name) => {
  db.failing.add(name);
  _addReport();
  await expect(sendDueAlert(db)).resolves.toBeUndefined();
  expect(console.error).toHaveBeenCalled();
});

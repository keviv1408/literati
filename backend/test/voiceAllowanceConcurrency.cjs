const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');

async function run() {
  const pool = new Pool();
  const account = randomUUID();
  const room = 'RACE01';

  async function _reserve(roomCode = room) {
    const { rows } = await pool.query('select public.reserve_metered_voice_window($1, $2) as reservation', [account, roomCode]);
    return rows[0].reservation;
  }

  async function _finish(claimId, issued) {
    const { rows } = await pool.query('select public.finish_voice_window($1, $2) as finished', [claimId, issued]);
    return rows[0].finished;
  }

  // A grant holds the balance, or the time left in the UTC month if that is shorter.
  async function _granted(balance, claimId) {
    const { rows } = await pool.query(`
      select least($1, extract(epoch from date_trunc('month', to_timestamp(started) at time zone 'UTC') + interval '1 month')
        - started)::int as seconds
      from (select expires_at - reserved_seconds as started from public.voice_windows where grant_id = $2) grants`, [balance, claimId]);
    return rows[0].seconds;
  }

  // A grant under 80 seconds has no separate admission period, so it reports no call length.
  function _callSeconds(granted) {
    return granted < 80 ? undefined : granted - 20;
  }

  try {
    const concurrent = await Promise.all([_reserve(), _reserve()]);
    const pending = concurrent.find((result) => result?.claim_id);
    assert.ok(pending);
    assert.equal(concurrent.filter((result) => result?.retry === true).length, 1);

    assert.equal(await _finish(pending.claim_id, false), true);
    const retry = await _reserve();
    assert.ok(retry?.claim_id);
    assert.notEqual(retry.claim_id, pending.claim_id);
    assert.equal(await _finish(pending.claim_id, false), false);
    assert.equal(await _finish(retry.claim_id, true), true);
    assert.equal(await _finish(retry.claim_id, false), false);

    const expected = { ...retry, claim_id: null };
    assert.deepEqual(await Promise.all([_reserve(), _reserve()]), [expected, expected]);

    const granted = await _granted(180 * 60, retry.claim_id);
    assert.equal(retry.call_seconds, _callSeconds(granted));
    if (granted < 180 * 60) {
      // The checks below need the full grant.
      await pool.query(`
        update public.voice_windows set expires_at = expires_at - reserved_seconds + 10800, reserved_seconds = 10800
        where grant_id = $1`, [retry.claim_id]);
    }
    assert.deepEqual(await Promise.all([_reserve('RACE02'), _reserve('RACE03')]), [null, null]);
    await pool.query(`
      update public.voice_windows set expires_at = expires_at - 3602, admit_until = admit_until - 3602
      where grant_id = $1`, [retry.claim_id]);
    await pool.query(`
      select public.record_voice_participation(account_id, room_code, $2, expires_at - reserved_seconds + 1, 3600)
      from public.voice_windows where grant_id = $1`, [retry.claim_id, randomUUID()]);
    const lastWindow = await Promise.all([_reserve('RACE02'), _reserve('RACE03')]);
    const [longer, shorter] = lastWindow.sort((a, b) => (b?.call_seconds ?? 0) - (a?.call_seconds ?? 0));
    const first = await _granted(120 * 60, longer.claim_id);
    assert.equal(longer.call_seconds, _callSeconds(first));
    if (first === 120 * 60) assert.equal(shorter, null);
    else assert.equal(shorter.call_seconds, _callSeconds(await _granted(120 * 60 - first, shorter.claim_id)));
  } finally {
    await pool.query('delete from public.voice_windows where account_id = $1', [account]);
  }

  // Racing grants and empty-history checks free only settled grants and never overbook the shared pool.
  const filler = 'FILL01';
  const racers = Array.from({ length: 60 }, () => randomUUID());
  try {
    const { rows: held } = await pool.query(`
      insert into public.voice_windows (month_start, account_id, room_code, expires_at, reserved_seconds, admit_until)
      select date_trunc('month', now() at time zone 'UTC')::date, gen_random_uuid(), $1,
        floor(extract(epoch from now())) - 300, 10800, floor(extract(epoch from now())) - 11080
      from generate_series(1, 49) returning grant_id`, [filler]);
    // This grant is still running, so its empty check must not free the pool.
    const { rows: running } = await pool.query(`
      insert into public.voice_windows (month_start, account_id, room_code, expires_at, reserved_seconds, admit_until)
      values (date_trunc('month', now() at time zone 'UTC')::date, gen_random_uuid(), $1,
        floor(extract(epoch from now())) + 1000, 10800, floor(extract(epoch from now())) - 100)
      returning grant_id`, [filler]);
    held.push(...running);
    assert.equal((await _reserve('RACE04')), null);
    const results = await Promise.all([
      ...held.map(({ grant_id: grantId }) => pool.query('select public.reconcile_voice_history($1, $2)', [grantId, '[]'])),
      ...racers.map((racer) => pool.query('select public.reserve_metered_voice_window($1, $2) as r', [racer, 'RACE05'])),
    ]);
    const waiting = racers.filter((_, index) => !results[held.length + index].rows[0].r?.claim_id);
    const retries = await Promise.all(waiting.map((racer) =>
      pool.query('select public.reserve_metered_voice_window($1, $2) as r', [racer, 'RACE05'])));
    const granted = racers.length - waiting.length + retries.filter(({ rows }) => rows[0].r?.claim_id).length;
    const { rows: [totals] } = await pool.query(`
      select sum(app_committed) as app, sum(committed) as account
      from public.voice_window_usage(date_trunc('month', now() at time zone 'UTC')::date, extract(epoch from now()), null)`);
    assert.ok(Number(totals.app) <= 540000 && Number(totals.account) <= 540000);
    const { rows: [month] } = await pool.query(
      `select extract(epoch from date_trunc('month', now() at time zone 'UTC') + interval '1 month' - now() at time zone 'UTC') as left`);
    // Near month end grants shrink, so only the full-size case has an exact count.
    if (Number(month.left) > 10800 + 60) {
      assert.equal(granted, 49);
      assert.equal(Number(totals.app), 540000);
    } else {
      assert.ok(granted >= 49);
    }
  } finally {
    await pool.query('delete from public.voice_windows where room_code = $1 or account_id = any($2::uuid[])', [filler, racers]);
    await pool.end();
  }
}

run().catch((error) => {
  console.error(error);
  // A failure in the first race skips the pool shutdown below it.
  process.exit(1);
});

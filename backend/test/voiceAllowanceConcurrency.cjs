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

    assert.equal(retry.call_seconds, 180 * 60 - 20);
    assert.deepEqual(await Promise.all([_reserve('RACE02'), _reserve('RACE03')]), [null, null]);
    await pool.query(`
      update public.voice_windows set expires_at = expires_at - 3602, admit_until = admit_until - 3602
      where grant_id = $1`, [retry.claim_id]);
    await pool.query(`
      select public.record_voice_participation(account_id, room_code, $2, expires_at - reserved_seconds + 1, 3600)
      from public.voice_windows where grant_id = $1`, [retry.claim_id, randomUUID()]);
    const lastWindow = await Promise.all([_reserve('RACE02'), _reserve('RACE03')]);
    assert.equal(lastWindow.filter((result) => result?.call_seconds === 120 * 60 - 20).length, 1);
    assert.equal(lastWindow.filter((result) => result === null).length, 1);
  } finally {
    await pool.query('delete from public.voice_windows where account_id = $1', [account]);
    await pool.end();
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

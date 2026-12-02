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

    assert.equal(retry.call_seconds, 20 * 60);
    const second = await _reserve('RACE02');
    assert.ok(await _finish(second.claim_id, true));
    const lastWindow = await Promise.all([_reserve('RACE03'), _reserve('RACE04')]);
    assert.equal(lastWindow.filter((result) => result?.claim_id).length, 1);
    assert.equal(lastWindow.filter((result) => result === null).length, 1);
    const { rows } = await pool.query(
      'select count(*)::int as windows, sum(reserved_seconds)::int as seconds from public.voice_windows where account_id = $1',
      [account],
    );
    assert.deepEqual(rows, [{ windows: 3, seconds: 3600 }]);
  } finally {
    await pool.query('delete from public.voice_windows where account_id = $1', [account]);
    await pool.end();
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

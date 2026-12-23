const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { Pool } = require('pg');

async function _untilBlocked(pool, pid) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const { rows } = await pool.query("select wait_event_type = 'Lock' as blocked from pg_stat_activity where pid = $1", [pid]);
    if (rows[0].blocked) return;
    await sleep(20);
  }
  throw new Error('The second call did not wait for the first');
}

async function run() {
  const pool = new Pool();
  const first = await pool.connect();
  const second = await pool.connect();
  const moderator = randomUUID();
  const player = randomUUID();
  const guest = randomUUID();
  const knownName = randomUUID();
  const report = {
    reporterId: randomUUID(), reporterIsGuest: true, reportedId: player, reportedIsGuest: false,
    kind: 'voice', reason: 'threats', subjectKey: randomUUID(),
  };

  // The second call runs into the first one's open transaction and settles after it commits.
  async function race(sql, params, laterParams = params) {
    await first.query('begin');
    const { rows } = await first.query(sql, params);
    const waiting = second.query(sql, laterParams).then(late => late.rows[0].result, error => error);
    await _untilBlocked(pool, second.processID);
    await first.query('commit');
    return [rows[0].result, await waiting];
  }
  async function count(table, column, id) {
    const { rows } = await pool.query(`select count(*)::integer as total from public.${table} where ${column} = $1`, [id]);
    return rows[0].total;
  }

  try {
    await pool.query('insert into auth.users (id) values ($1)', [moderator]);
    await pool.query('insert into public.moderators (user_id) values ($1)', [moderator]);

    assert.deepEqual(await race('select public.submit_player_report($1) as result', [report]), ['created', 'duplicate']);
    assert.equal(await count('player_reports', 'reported_id', player), 1);

    const alerts = await race('select public.claim_report_alert() as result', []);
    assert.ok(alerts[0] > 0);
    assert.equal(alerts[1], 0);

    const { rows: [{ id }] } = await pool.query('select id from public.player_reports where reported_id = $1', [player]);
    const [saved, refused] = await race("select public.apply_moderation($1, $2, 'suspend', 'Threats', $3) as result",
      [moderator, player, { reportIds: [id] }]);
    assert.ok(saved.logId);
    assert.equal(refused.code, 'P0002');
    assert.equal(await count('player_restrictions', 'player_id', player), 1);
    assert.equal(await count('moderator_log', 'player_id', player), 1);

    await pool.query("insert into public.player_restrictions (player_id, kind, created_by) values ($1, 'voice', $2)", [guest, moderator]);
    await race('select public.merge_guest_safety($1, $2) as result', [guest, player]);
    assert.equal(await count('player_restrictions', 'player_id', player), 2);

    // Two guests sign in at once, and one of them had blocked the other.
    for (const blockerFirst of [false, true]) {
      const [blocked, blockedAccount, blocker, blockerAccount] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      await pool.query('insert into public.player_blocks (blocker_id, blocked_id, blocker_is_guest, known_name) values ($1, $2, true, $3)',
        [blocker, blocked, knownName]);
      const signIns = [[blocked, blockedAccount], [blocker, blockerAccount]];
      if (blockerFirst) signIns.reverse();
      await race('select public.merge_guest_safety($1, $2) as result', ...signIns);
      const { rows } = await pool.query('select blocked_id from public.player_blocks where blocker_id = $1', [blockerAccount]);
      assert.deepEqual(rows.map(row => row.blocked_id).sort(), [blocked, blockedAccount].sort());
    }
  } finally {
    await first.query('rollback');
    first.release();
    second.release();
    try {
      await pool.query('delete from public.player_reports where reported_id = $1', [player]);
      await pool.query('delete from public.player_restrictions where player_id = any($1)', [[player, guest]]);
      await pool.query('delete from public.moderator_log where player_id = $1', [player]);
      await pool.query('delete from public.player_blocks where known_name = $1', [knownName]);
      await pool.query('update public.report_alerts set last_attempt_at = null where only_row');
      await pool.query('delete from auth.users where id = $1', [moderator]);
    } finally {
      await pool.end();
    }
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

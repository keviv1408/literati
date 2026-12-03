const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');

async function run() {
  const pool = new Pool();
  const capture = await pool.connect();
  const writer = await pool.connect();
  const room = randomUUID();
  const generation = randomUUID();
  const recordings = [{ playerId: randomUUID(), avatarId: 'avatar-1', customTaunts: { given: [], denied: [] } }];
  try {
    await writer.query(
      `insert into public.rooms (id, code, invite_code, player_count, card_removal_variant, status, game_start_id)
       values ($1, $2, $3, 6, 'remove_7s', 'starting', $4)`,
      [room, room.slice(0, 6).toUpperCase(), room.slice(0, 16), generation],
    );
    await writer.query(
      "select public.save_game_update($1,$2,0,$3,null,$4,'in_progress')",
      [room, generation, randomUUID(), { status: 'active', botDelayMs: 6000 }],
    );
    await capture.query('begin');
    const { rows } = await capture.query('select public.capture_game_taunts($1,$2,$3) as recordings',
      [room, generation, JSON.stringify(recordings)]);
    assert.deepEqual(rows[0].recordings, recordings);

    // A foreign key or shared room lock would stall this write until capture commits.
    await writer.query("set lock_timeout = '1s'");
    const event = { changes: [[['botDelayMs'], 7000]] };
    await writer.query("select public.save_game_update($1,$2,1,$3,$4,null,'in_progress')",
      [room, generation, randomUUID(), event]);
    const saved = await writer.query('select event from public.game_updates where room_id = $1 and sequence = 1', [room]);
    assert.deepEqual(saved.rows[0].event, event);
  } finally {
    await capture.query('rollback');
    capture.release();
    writer.release();
    try {
      await pool.query('delete from public.rooms where id = $1', [room]);
    } finally {
      await pool.end();
    }
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

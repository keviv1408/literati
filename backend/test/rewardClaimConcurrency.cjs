const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');

async function run() {
  const pool = new Pool();
  const account = randomUUID();
  const rival = randomUUID();
  const generations = Array.from({ length: 4 }, () => randomUUID());
  async function receipt(generation) {
    const { rows } = await pool.query(
      'insert into reward_finishes(match_generation,seat_player_id,receipt,credited_account) values ($1, gen_random_uuid(), gen_random_uuid(), null) returning receipt',
      [generation],
    );
    return rows[0].receipt;
  }
  async function claim(owner, ids) {
    const { rows } = await pool.query('select * from claim_reward_finishes($1, $2)', [owner, ids]);
    assert.deepEqual(rows[0].settled.sort(), [...ids].sort());
    return rows[0].added;
  }
  try {
    await pool.query('insert into auth.users(id) values($1), ($2)', [account, rival]);
    await pool.query('update user_stats set games_completed=2 where user_id=$1', [account]);
    const ids = await Promise.all(generations.slice(0, 3).map(receipt));
    const duplicateSeat = await receipt(generations[0]);
    const races = await Promise.all([claim(account, ids), claim(account, [...ids, duplicateSeat])]);
    assert.equal(races[0] + races[1], 3);
    assert.equal(await claim(account, ids), 0);
    const { rows } = await pool.query(
      'select games_completed, games_completed + (select count(*)::int from reward_finishes where credited_account=$1) as total from user_stats where user_id=$1',
      [account],
    );
    assert.deepEqual(rows[0], { games_completed: 2, total: 5 });
    const contested = await receipt(generations[3]);
    const claims = await Promise.all([claim(account, [contested]), claim(rival, [contested])]);
    assert.equal(claims[0] + claims[1], 1);
  } finally {
    await pool.query('delete from reward_finishes where match_generation=any($1)', [generations]);
    await pool.query('delete from auth.users where id=any($1)', [[account, rival]]);
    await pool.end();
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

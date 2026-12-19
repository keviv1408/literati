const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');

async function run() {
  const pool = new Pool();
  const account = randomUUID();
  const rival = randomUUID();
  const generations = Array.from({ length: 5 }, () => randomUUID());
  async function receipt(generation) {
    const { rows } = await pool.query(
      'insert into reward_finishes(match_generation,seat_player_id,receipt,credited_account) values ($1, gen_random_uuid(), gen_random_uuid(), null) returning receipt',
      [generation],
    );
    return rows[0].receipt;
  }
  async function total(owner) {
    const { rows } = await pool.query('select reward_total($1)::int as total', [owner]);
    return rows[0].total;
  }
  async function claim(owner, ids) {
    const { rows } = await pool.query('select * from claim_reward_finishes($1, $2)', [owner, ids]);
    assert.deepEqual(rows[0].settled.sort(), [...ids].sort());
    return rows[0].added;
  }
  try {
    await pool.query('insert into auth.users(id) values($1), ($2)', [account, rival]);
    await pool.query('insert into reward_baselines(account_id,games) values($1,2)', [account]);
    const ids = await Promise.all(generations.slice(0, 3).map(receipt));
    const duplicateSeat = await receipt(generations[0]);
    const races = await Promise.all([claim(account, ids), claim(account, [...ids, duplicateSeat])]);
    assert.equal(races[0] + races[1], 3);
    assert.equal(await claim(account, ids), 0);
    assert.equal(await total(account), 5);
    const contested = await receipt(generations[3]);
    const claims = await Promise.all([claim(account, [contested]), claim(rival, [contested])]);
    assert.equal(claims[0] + claims[1], 1);

    // The rival's own finish for a match already credits that generation.
    await pool.query(
      'insert into reward_finishes(match_generation,seat_player_id,credited_account) values ($1,$2,$2)',
      [generations[4], rival],
    );
    const before = await total(rival);
    const sameMatch = [await receipt(generations[4]), await receipt(generations[4])];
    const retries = await Promise.all([
      claim(rival, sameMatch), claim(rival, [sameMatch[0]]), claim(rival, [sameMatch[1]]), claim(rival, sameMatch),
    ]);
    assert.deepEqual(retries, [0, 0, 0, 0]);
    assert.equal(await total(rival), before);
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

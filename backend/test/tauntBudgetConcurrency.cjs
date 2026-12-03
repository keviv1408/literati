const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');

async function run() {
  const pool = new Pool();
  const accounts = Array.from({ length: 8 }, () => randomUUID());
  const tokens = accounts.map(() => randomUUID());
  const baseline = randomUUID();

  try {
    await pool.query('insert into auth.users(id) select unnest($1::uuid[])', [accounts]);
    await pool.query('insert into public.taunt_recording_budget(token,reserved_at,credits) values($1,now(),29940)', [baseline]);
    const results = await Promise.all(accounts.map((account, index) =>
      pool.query("select public.begin_taunt_save($1,'given',0,'Hi','avatar-1',$2) as result", [account, tokens[index]])));
    const statuses = results.map(({ rows }) => rows[0].result.status);
    assert.equal(statuses.filter(status => status === 'reserved').length, 1);
    assert.equal(statuses.filter(status => status === 'site_quota').length, 7);
    const winner = tokens[statuses.indexOf('reserved')];
    await Promise.all([1, 2, 3].map(cost => pool.query('select public.settle_taunt_credits($1,$2)', [winner, cost])));
    const { rows } = await pool.query('select credits from public.taunt_recording_budget where token=$1', [winner]);
    assert.ok([1, 2, 3].includes(Number(rows[0].credits)));
  } finally {
    await pool.query('delete from public.taunt_recording_budget where token=any($1::uuid[])', [[...tokens, baseline]]);
    await pool.query('delete from auth.users where id=any($1::uuid[])', [accounts]);
    await pool.end();
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

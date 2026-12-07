const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');

async function run() {
  const pool = new Pool();
  const accounts = Array.from({ length: 8 }, () => randomUUID());
  const tokens = accounts.map(() => randomUUID());
  const baseline = randomUUID();
  const avatars = ['avatar-1', 'avatar-2'];
  const avatarTokens = avatars.map(() => randomUUID());
  const monthlyOwner = randomUUID();
  const appendTokens = Array.from({ length: 11 }, () => randomUUID());
  const replacement = randomUUID();

  try {
    await pool.query('insert into auth.users(id) select unnest($1::uuid[])', [[...accounts, monthlyOwner]]);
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

    await pool.query('delete from public.taunt_recording_budget where token=$1', [baseline]);
    const owner = accounts[0];
    const attempts = await Promise.all(avatars.map((avatar, index) =>
      pool.query("select public.begin_taunt_save($1,'denied',1,'Hi',$2,$3) as result", [owner, avatar, avatarTokens[index]])));
    const outcomes = attempts.map(({ rows }) => rows[0].result.status);
    assert.deepEqual([...outcomes].sort(), ['busy', 'reserved']);
    const reserved = outcomes.indexOf('reserved');
    const completed = await Promise.all(avatars.map((avatar, index) =>
      pool.query("select public.complete_taunt_save($1,'denied',1,'Hi',$2,$3,$4) as result",
        [owner, avatar, `${owner}/${avatarTokens[index]}.wav`, avatarTokens[index]])));
    assert.equal(completed[reserved].rows[0].result.status, 'saved');
    assert.equal(completed[1 - reserved].rows[0].result.status, 'stale');
    const recordings = await pool.query("select avatar_id from public.user_avatar_taunts where user_id=$1 and outcome='denied'", [owner]);
    assert.deepEqual(recordings.rows, [{ avatar_id: avatars[reserved] }]);

    const appends = await Promise.all(appendTokens.map((token, index) =>
      pool.query("select public.begin_taunt_save($1,'given',-1,$2,'avatar-1',$3) as result",
        [monthlyOwner, 'Line ' + index, token])));
    const holds = appends.map(({ rows }, index) => ({ ...rows[0].result, index })).filter(row => row.status === 'reserved');
    assert.equal(holds.length, 10);
    assert.equal(appends.filter(({ rows }) => rows[0].result.status === 'busy').length, 1);
    assert.equal(new Set(holds.map(row => row.slot)).size, 10);
    const expired = holds.pop();
    await pool.query("update public.user_taunts set pending_until=now()-interval '1 second' where pending_token=$1",
      [appendTokens[expired.index]]);
    const newHold = await pool.query("select public.begin_taunt_save($1,'denied',-1,'Replacement','avatar-2',$2) as result",
      [monthlyOwner, replacement]);
    assert.equal(newHold.rows[0].result.status, 'reserved');
    const jobs = holds.map(({ slot, index }) => ['given', slot, 'Line ' + index, 'avatar-1', appendTokens[index]]);
    jobs.push(['denied', newHold.rows[0].result.slot, 'Replacement', 'avatar-2', replacement]);
    const charges = await Promise.all(jobs.map(([outcome, slot, text, avatar, token]) =>
      pool.query('select public.complete_taunt_save($1,$2,$3,$4,$5,$6,$7) as result',
        [monthlyOwner, outcome, slot, text, avatar, monthlyOwner + '/' + token + '.wav', token])));
    assert.ok(charges.every(({ rows }) => rows[0].result.status === 'saved'));
    assert.deepEqual(charges.map(({ rows }) => rows[0].result.remaining).sort((a, b) => a - b), [0,1,2,3,4,5,6,7,8,9]);
    const { rows: usage } = await pool.query('select generation_count from public.user_taunt_monthly_usage where user_id=$1', [monthlyOwner]);
    assert.equal(usage[0].generation_count, 10);
  } finally {
    await pool.query('delete from public.taunt_recording_budget where token=any($1::uuid[])',
      [[...tokens, ...avatarTokens, ...appendTokens, baseline, replacement]]);
    await pool.query('delete from auth.users where id=any($1::uuid[])', [[...accounts, monthlyOwner]]);
    await pool.end();
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

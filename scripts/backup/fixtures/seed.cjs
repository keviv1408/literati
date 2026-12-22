'use strict';

const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { readdirSync, readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const backend = createRequire(require.resolve('../../../backend/package.json'));
const { Client } = backend('pg');
const { WaveFile } = backend('wavefile');
const { getSupabaseClient } = backend('./src/db/supabase');
const { createGameState, persistGameState } = backend('./src/game/gameState');
const { buildDeck } = backend('./src/game/deck');
const { validateAsk, applyAsk } = backend('./src/game/gameEngine');

async function _schema(sql) {
  const { rows: [current] } = await sql.query(`
    select to_regclass('public.rooms') is null and not exists(select from auth.users)
           and not exists(select from storage.buckets) as empty
  `);
  assert.ok(current.empty);
  await sql.query(`
    alter default privileges in schema public grant all on tables to service_role;
    create schema if not exists supabase_migrations;
    create table if not exists supabase_migrations.schema_migrations(version text primary key, statements text[], name text);
  `);
  const migrations = path.join(path.dirname(backend.resolve('./package.json')), 'supabase', 'migrations');
  // These two superseded definitions conflict with the schema used by the application.
  const ignored = new Set(['002_create_user_profiles.sql', '003_oauth_auto_profile.sql']);
  const files = readdirSync(migrations).sort().filter(file => file.endsWith('.sql') && !ignored.has(file));
  for (const file of files) {
    try {
      await sql.query(readFileSync(path.join(migrations, file), 'utf8'));
    } catch {
      throw new Error('Fixture schema failed at ' + file);
    }
  }
  await sql.query(`
    insert into supabase_migrations.schema_migrations(version, statements, name)
    values ('20261202083521', array['select 1'], 'disposable_fixture');
    notify pgrst, 'reload schema';
  `);
  await sql.query(readFileSync(path.join(__dirname, 'ensure-rls.sql'), 'utf8'));
  await sql.query(readFileSync(path.join(__dirname, 'check-rls.sql'), 'utf8'));
}

async function _savedGame(sql, api, owner) {
  const roomId = randomUUID();
  const generation = randomUUID();
  await sql.query(`insert into public.rooms (id, code, host_user_id, invite_code, player_count,
    card_removal_variant, status, game_start_id) values ($1, 'DRILL1', $2, $3, 6, 'remove_7s', 'starting', $4)`,
  [roomId, owner, randomBytes(8).toString('hex'), generation]);
  const seats = Array.from({ length: 6 }, (_, index) => ({
    playerId: index ? randomUUID() : owner, displayName: 'Drill seat ' + index,
    seatIndex: index, teamId: 1 + index % 2, avatarId: 'avatar-1', isBot: index > 0, isGuest: false,
  }));
  const game = createGameState({ roomCode: 'DRILL1', roomId, generation, variant: 'remove_7s', playerCount: 6, seats });
  await persistGameState(game, api);
  const asker = game.players.find(player => player.playerId === game.currentTurnPlayerId);
  const target = game.players.find(player => player.teamId !== asker.teamId);
  const card = buildDeck(game.variant).find(card => validateAsk(game, asker.playerId, target.playerId, card).valid);
  assert.ok(card);
  applyAsk(game, asker.playerId, target.playerId, card);
  await persistGameState(game, api);
}

async function _media(sql, api, owner) {
  const token = randomUUID();
  const audioPath = owner + '/' + token + '.wav';
  const wav = new WaveFile();
  wav.fromScratch(1, 24000, '16', Int16Array.from({ length: 2400 }, (_, i) => 600 * Math.sin(i / 10)));
  const upload = await api.storage.from('custom-taunts').upload(audioPath, wav.toBuffer(), { contentType: 'audio/wav' });
  if (upload.error) throw upload.error;
  const { rows: [lease] } = await sql.query(
    "select public.begin_taunt_save($1,'given',0,'Practice round','avatar-1',$2)->>'status' as status", [owner, token]);
  assert.equal(lease.status, 'reserved');
  const { rows: [saved] } = await sql.query(
    "select public.complete_taunt_save($1,'given',0,'Practice round','avatar-1',$2,$3)->>'status' as status", [owner, audioPath, token]);
  assert.equal(saved.status, 'saved');
}

async function _seed() {
  let stage = 'configuration';
  const loopback = ['localhost', '127.0.0.1', '[::1]'];
  assert.ok(process.env.PGDATABASE && process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
  const db = new URL(process.env.PGDATABASE);
  const url = new URL(process.env.SUPABASE_URL);
  assert.ok(['postgres:', 'postgresql:'].includes(db.protocol) && loopback.includes(db.hostname) && !db.search);
  assert.ok(['http:', 'https:'].includes(url.protocol) && loopback.includes(url.hostname));
  assert.ok(!process.env.GAME_SAVE_DATABASE_URL);
  const sql = new Client({ connectionString: db.href, connectionTimeoutMillis: 15000 });
  const api = getSupabaseClient();
  await sql.connect();
  try {
    stage = 'initializing source schema';
    await _schema(sql);
    stage = 'waiting for source schema cache';
    for (let attempt = 0; attempt < 20; attempt++) {
      const result = await api.from('rooms').select('id,game_updates(sequence)').limit(1);
      if (!result.error) break;
      if (attempt === 19) throw result.error;
      await delay(500);
    }
    stage = 'creating the synthetic Auth identity and reading its triggered rows';
    const account = await api.auth.admin.createUser({
      email: randomUUID() + '@example.invalid', password: randomBytes(32).toString('hex'), email_confirm: true,
    });
    if (account.error) throw account.error;
    const owner = account.data.user.id;
    const profile = await sql.query('select from public.user_profiles where id = $1', [owner]);
    assert.equal(profile.rowCount, 1);
    stage = 'seeding player stats, a claimed guest finish and an equipped reward';
    await sql.query('select public.increment_user_stats($1, 2, 2, 1, 1, 2, 1, 3)', [owner]);
    await sql.query(`insert into public.reward_finishes(match_generation,seat_player_id,receipt,credited_account,redeemed_by)
      values (gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),$1,$1)`, [owner]);
    await sql.query('insert into public.reward_baselines(account_id, games) values ($1, 2)', [owner]);
    // An older match that ended with a bot in the seat: rewards count it, stats do not.
    await sql.query(`insert into public.reward_finishes(match_generation,seat_player_id,credited_account)
      values (gen_random_uuid(),$1,$1)`, [owner]);
    await sql.query("update public.user_profiles set deck_id = 'last-train-home' where id = $1", [owner]);
    await sql.query("insert into public.reward_reveals(account_id,reward_id) values ($1, 'impossible-hotel')", [owner]);
    stage = 'saving a game checkpoint and move';
    await _savedGame(sql, api, owner);
    stage = 'uploading and linking a playable WAV';
    await _media(sql, api, owner);
    console.log('Disposable source fixture ready.');
  } catch (error) {
    console.error(error?.message?.startsWith('Fixture schema failed at ') ? error.message : 'Fixture failed while ' + stage);
    process.exitCode = 1;
  } finally {
    await sql.end();
  }
}

_seed().catch(() => {
  console.error('Use a fresh local Supabase source and explicit loopback database and API URLs.');
  process.exitCode = 1;
});

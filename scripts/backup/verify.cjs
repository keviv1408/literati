'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const backend = createRequire(require.resolve('../../backend/package.json'));
const { Client } = backend('pg');
const { WaveFile } = backend('wavefile');
const { getSupabaseClient } = backend('./src/db/supabase');
const {
  GAME_SNAPSHOT_FIELDS, readGameSnapshot, restoreGameState, serializeForPlayer,
} = backend('./src/game/gameState');
const { getPublicSeatNames } = backend('./src/sessions/accountProfile');
const { getRewardProgress } = backend('./src/services/rewards');
const { getTauntSlots } = backend('./src/services/customTaunts');

async function _access(sql) {
  const { rows: [access] } = await sql.query(`
    select has_function_privilege('literati_game_writer',
             'public.save_game_update(uuid,uuid,int,uuid,jsonb,jsonb,public.room_status)', 'EXECUTE') as can_save,
           has_column_privilege('literati_game_writer','public.rooms','game_state','UPDATE') as can_checkpoint,
           has_column_privilege('authenticated','public.rooms','game_state','SELECT') as exposes_checkpoint,
           (select count(distinct f.proname) = 2 from pg_trigger t join pg_proc f on f.oid = t.tgfoid
            where t.tgrelid = 'auth.users'::regclass and t.tgenabled in ('A','O')
              and f.pronamespace = 'public'::regnamespace and f.proname in ('initialize_user_stats','initialize_user_profile')
           ) as signup_triggers
  `);
  assert.deepEqual(access, { can_save: true, can_checkpoint: true, exposes_checkpoint: false, signup_triggers: true });
  return true;
}

async function _game(sql, api) {
  const { rows: [candidate] } = await sql.query(`
    select id from public.rooms where status in ('in_progress', 'completed') and game_state is not null
    order by (game_sequence > checkpoint_sequence) desc, (status = 'in_progress') desc, updated_at desc limit 1
  `);
  if (!candidate) return false;
  const { data: room, error } = await api.from('rooms').select(`id,code,status,${GAME_SNAPSHOT_FIELDS}`)
    .eq('id', candidate.id).single();
  if (error) throw error;
  const snapshot = readGameSnapshot(room);
  const names = await getPublicSeatNames(api, snapshot.players);
  const game = restoreGameState(snapshot, room.code, room.id, names);
  const seat = game.players.find(player => !player.isBot) ?? game.players[0];
  const view = serializeForPlayer(game, seat.playerId);
  assert.equal(view.gameState.status, room.status === 'in_progress' ? 'active' : 'completed');
  assert.ok([6, 8].includes(view.playerCount));
  assert.equal(view.players.length, view.playerCount);
  assert.deepEqual(view.myHand, snapshot.hands[seat.playerId]);
  assert.equal(view.askHistory.length, (snapshot.moveHistory ?? []).filter(move => move.type === 'ask').length);
  return room.game_sequence > room.checkpoint_sequence ? 'checkpoint and journal replayed' : 'checkpoint opened';
}

async function _account(sql, api) {
  const { rows: [account] } = await sql.query(`
    select u.id, p.display_name, i.provider from auth.identities i join auth.users u on u.id = i.user_id
    left join public.user_profiles p on p.id = u.id
    left join public.user_stats s on s.user_id = u.id
    where not coalesce(u.is_anonymous, false) and u.deleted_at is null
    order by coalesce(s.games_completed, 0) +
      (select count(*) from public.reward_finishes f where f.credited_account = u.id and f.receipt is not null) desc,
      u.id, i.provider limit 1
  `);
  if (!account) return false;
  const { data: { user }, error } = await api.auth.admin.getUserById(account.id);
  if (error) throw error;
  assert.equal(user.id, account.id);
  assert.ok(user.identities?.some(identity => identity.user_id === user.id && identity.provider === account.provider));
  const profile = await api.from('user_profiles').select('id,display_name').eq('id', user.id).single();
  if (profile.error) throw profile.error;
  assert.ok(account.display_name);
  assert.equal(profile.data.id, user.id);
  assert.equal(profile.data.display_name, account.display_name);
  return _rewards(sql, api, account.id);
}

async function _rewards(sql, api, accountId) {
  const { rows: [stats] } = await sql.query(`
    select s.user_id, s.games_played, s.games_completed, s.wins, s.losses,
           s.declarations_correct, s.declarations_incorrect, s.declarations_attempted,
           p.deck_id, p.avatar_id
    from public.user_stats s join public.user_profiles p on p.id = s.user_id
    where s.user_id = $1
  `, [accountId]);
  assert.ok(stats);
  const { user_id, deck_id, avatar_id, ...counters } = stats;
  const result = await api.from('user_stats').select(Object.keys(counters).join(',')).eq('user_id', user_id).single();
  if (result.error) throw result.error;
  assert.deepEqual(result.data, counters);
  assert.ok(counters.games_completed <= counters.games_played);
  assert.ok(counters.wins + counters.losses <= counters.games_completed);
  const { rows: [schema] } = await sql.query("select to_regclass('public.reward_baselines') is not null as baselines");
  // A snapshot from before 2026-12-19 has no baselines. Its total is the finished games plus the claimed guest games.
  const { rows: [{ total }] } = await sql.query(schema.baselines ? `
    select (coalesce((select games from public.reward_baselines where account_id = $1), 0)
      + (select count(*) from public.reward_finishes where credited_account = $1))::int as total
  ` : `
    select ((select games_completed from public.user_stats where user_id = $1)
      + (select count(*) from public.reward_finishes where credited_account = $1 and receipt is not null))::int as total
  `, [user_id]);
  const { rows: unlocked } = await sql.query(`
    select c.id, r.reward_id is null as unseen from public.reward_catalog c
    left join public.reward_reveals r on r.reward_id = c.id and r.account_id = $1
    where c.games <= $2 order by c.games
  `, [user_id, total]);
  const progress = await getRewardProgress(api, user_id);
  assert.equal(progress.total, total);
  assert.deepEqual(progress.owned, unlocked.map(row => row.id));
  assert.deepEqual(progress.unseen, unlocked.filter(row => row.unseen).map(row => row.id));
  assert.deepEqual(progress.equipped, { avatarId: avatar_id ?? 'avatar-1', deckId: deck_id });
  return unlocked.length ? true : false;
}

async function _taunt(sql, api) {
  const { rows: [schema] } = await sql.query("select to_regclass('public.user_avatar_taunts') is not null as per_avatar");
  const table = schema.per_avatar ? 'user_avatar_taunts' : 'user_taunts';
  const { rows: [taunt] } = await sql.query(`
    select user_id, avatar_id, outcome, slot, text, audio_path from public.${table}
    where audio_path is not null order by user_id, avatar_id, outcome, slot limit 1
  `);
  if (!taunt) return false;
  const audioUrl = api.storage.from('custom-taunts').getPublicUrl(taunt.audio_path).data.publicUrl;
  if (schema.per_avatar) {
    const { slots } = await getTauntSlots(taunt.user_id, api, taunt.avatar_id);
    const slot = slots.find(item => item.outcome === taunt.outcome && item.slot === taunt.slot);
    assert.equal(slot.text, taunt.text);
    assert.equal(slot.avatarId, taunt.avatar_id);
    assert.equal(slot.audioUrl, audioUrl);
  } else {
    const { data, error } = await api.from('user_taunts').select('text,avatar_id,audio_path')
      .eq('user_id', taunt.user_id).eq('outcome', taunt.outcome).eq('slot', taunt.slot).single();
    if (error) throw error;
    assert.deepEqual(data, { text: taunt.text, avatar_id: taunt.avatar_id, audio_path: taunt.audio_path });
  }
  assert.equal(new URL(audioUrl).origin, new URL(process.env.SUPABASE_URL).origin);
  const response = await fetch(audioUrl, { redirect: 'error', signal: AbortSignal.timeout(30000) });
  assert.equal(response.status, 200);
  const audio = new WaveFile(new Uint8Array(await response.arrayBuffer()));
  assert.ok(audio.getSamples().length > 0);
  return true;
}

function _databaseClient(env = process.env) {
  assert.ok(env.PGDATABASE);
  const uri = /^postgres(ql)?:\/\//.test(env.PGDATABASE) ? new URL(env.PGDATABASE) : null;
  const params = uri?.searchParams;
  const queryHost = params?.get('host');
  if (params?.has('hostaddr') || (uri?.hostname && (params.has('host') || params.has('port'))) ||
      (queryHost != null && (!queryHost.startsWith('/') || params.getAll('host').length !== 1))) {
    throw new Error('Unexpected database host override');
  }
  const authorityHost = uri?.hostname && decodeURIComponent(uri.hostname).replace(/^\[(.+)\]$/, '$1');
  const host = authorityHost || queryHost || env.PGHOST || 'localhost';
  const config = { host, database: env.PGDATABASE, connectionTimeoutMillis: 15000, statement_timeout: 30000 };
  const name = host.toLowerCase().replace(/\.$/, '');
  if (host.startsWith('/') || ['localhost', '127.0.0.1', '::1'].includes(name)) {
    if (uri) config.connectionString = uri.href;
    return new Client(config);
  }
  const supabase = name.endsWith('.pooler.supabase.com') || /^db\.[a-z0-9-]+\.supabase\.co$/.test(name);
  const root = supabase ? backend.resolve('./src/db/prod-ca-2021.crt') : params?.get('sslrootcert') || env.PGSSLROOTCERT;
  config.ssl = { rejectUnauthorized: true };
  if (root && root !== 'system') config.ssl.ca = readFileSync(root, 'utf8');
  const cert = params?.get('sslcert') || env.PGSSLCERT;
  const key = params?.get('sslkey') || env.PGSSLKEY;
  if (cert) config.ssl.cert = readFileSync(cert);
  if (key) config.ssl.key = readFileSync(key);
  if (uri) {
    // pg gives URI options precedence over the verified TLS settings.
    for (const key of new Set(params.keys())) {
      if (!['application_name', 'connect_timeout', 'channel_binding'].includes(key)) params.delete(key);
    }
    if (!uri.hostname) params.set('host', host);
    config.connectionString = uri.href;
  }
  return new Client(config);
}

async function _main() {
  const sql = _databaseClient();
  const api = getSupabaseClient();
  await sql.connect();
  try {
    for (const [description, check] of [
      ['Writer grants, checkpoint privacy and signup triggers', _access],
      ['Saved game', _game], ['Player account, Auth identity, profile, stats and rewards', _account],
      ['Custom taunt WAV playback', _taunt],
    ]) {
      try {
        const result = await check(sql, api);
        if (result) {
          console.log(`${description}: passed${typeof result === 'string' ? ' (' + result + ')' : ''}`);
        } else {
          console.log(`${description}: incomplete (no qualifying saved record)`);
          if (!process.exitCode) process.exitCode = 2;
        }
      } catch {
        // Database and SDK exceptions can include the entire player record.
        console.error(`${description}: failed`);
        process.exitCode = 1;
      }
    }
  } finally {
    await sql.end();
  }
}

if (require.main === module) {
  _main().catch(() => {
    console.error('Could not connect to the restore target. Check database and API settings.');
    process.exitCode = 1;
  });
}

module.exports = { _databaseClient };

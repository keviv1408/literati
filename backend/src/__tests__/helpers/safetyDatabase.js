'use strict';

const { randomUUID } = require('node:crypto');

const NOTHING_SAVED = {
  ageGroup: null, rulesVersion: null, answeredAt: null, restrictions: [], removedNames: [], removedLines: [], blocked: [],
};

const _json = value => JSON.parse(JSON.stringify(value));

// A report is kept as it was sent, with a status only once a moderator closed it, or as the row that a test put there.
const _isOpen = ({ status = 'open' }) => status === 'open';
const _reportRow = report => 'reported_id' in report ? report : {
  reporter_id: report.reporterId, reported_id: report.reportedId, kind: report.kind, subject_key: report.subjectKey, status: report.status ?? 'open',
};

/** A column, or a key inside a JSON column, such as `detail->>lineId`. */
function _valueIn(row, column) {
  const [name, key] = column.split('->>');
  return (key ? row[name]?.[key] : row[name]) ?? null;
}

function _compare(a, b, sorts) {
  for (const { column, ascending } of sorts) {
    if (a[column] !== b[column]) return (a[column] < b[column] ? -1 : 1) * (ascending ? 1 : -1);
  }
  return 0;
}

function _require(condition, code) {
  if (!condition) throw Object.assign(new Error('refused'), { code, details: 'Failing row contains the whole request.' });
}

const _isActive = ({ lifted_at: liftedAt, expires_at: expiresAt }) => !liftedAt && !(Date.parse(expiresAt) <= Date.now());
const KIND_OF = { voice_off: 'voice', lines_off: 'lines', suspend: 'suspended' };

const _hasOptions = {
  remove_name: ({ nameKey }) => nameKey,
  remove_line: ({ lineId, textKey }) => lineId && textKey,
  lift: ({ restrictionId }) => restrictionId,
  clear_age: () => true,
  dismiss: (_options, reportIds) => reportIds.length > 0,
};

/** apply_moderation as the migration has it, with its checks in the same order, but all of them before the first change. */
function _applyModeration(db, { p_moderator: moderator, p_player: player, p_action: action, p_note: note, p_options: { reportIds = [], ...options } }) {
  const now = new Date().toISOString();
  _require(db.moderators.some(row => row.user_id === moderator), '42501');
  _require(KIND_OF[action] ? !(Date.parse(options.expiresAt) <= Date.now()) : _hasOptions[action]?.(options, reportIds), '22023');
  const reports = db.player_reports.filter(row => reportIds.includes(row.id) && row.reported_id === player && row.status === 'open');
  _require(reports.length === new Set(reportIds).size, 'P0002');
  const profile = db.user_profiles.find(({ id }) => id === player);
  const restriction = db.player_restrictions.find(row => row.id === options.restrictionId && row.player_id === player && _isActive(row));
  _require(action !== 'remove_name' || !profile || options.defaultName, '23502');
  _require(action !== 'remove_line' || (profile && profile.hasLines !== false), '22023');
  _require(action !== 'lift' || restriction, '22023');
  _require(action !== 'clear_age' || profile, '22023');
  _require(note.trim() && [...note].length <= 500, '23514');
  const audioPath = action === 'remove_line' ? `${player}/${options.lineId}.wav` : null;
  const _restrict = (kind, values) => db.player_restrictions.push({
    id: randomUUID(), player_id: player, kind, name_key: null, expires_at: null, created_at: now, created_by: moderator, lifted_at: null, ...values,
  });
  if (action === 'remove_name') {
    _restrict('name', { name_key: options.nameKey });
    if (profile) Object.assign(profile, { display_name: options.defaultName, nickname_suggestion: options.defaultName });
  } else if (action === 'remove_line') {
    if (!db.removed_lines.some(row => row.line_id === options.lineId)) {
      db.removed_lines.push({ line_id: options.lineId, user_id: player, text_key: options.textKey, audio_path: audioPath, removed_at: now });
    }
    db.user_avatar_taunts = db.user_avatar_taunts.filter(row => row.audio_path !== audioPath);
  } else if (action === 'lift') {
    restriction.lifted_at = now;
  } else if (action === 'clear_age') {
    profile.age_group = null;
    Object.assign(db.safety[player], { ageGroup: null, rulesVersion: null, answeredAt: null });
  } else if (action !== 'dismiss') {
    _restrict(KIND_OF[action], { expires_at: options.expiresAt });
  }
  for (const report of reports) Object.assign(report, { status: action === 'dismiss' ? 'dismissed' : 'actioned', closed_at: now, closed_by: moderator });
  const id = randomUUID();
  db.moderator_log.push({
    id, moderator_id: moderator, action, player_id: player, report_ids: reportIds, detail: { ...options, ...(audioPath && { audioPath }) }, note, created_at: now,
  });
  return { logId: id, audioPath };
}

function _safetyOf(db, id) {
  const { restrictions, removedNames, removedLines, ...saved } = { ...NOTHING_SAVED, ...db.safety[id] };
  const active = db.player_restrictions.filter(row => row.player_id === id && _isActive(row));
  const limits = active.filter(({ kind }) => kind !== 'name').toSorted((a, b) => (Date.parse(a.expires_at) || Infinity) - (Date.parse(b.expires_at) || Infinity));
  return {
    ...saved,
    restrictions: [...restrictions, ...limits.map(row => ({ id: row.id, kind: row.kind, expiresAt: row.expires_at }))],
    removedNames: [...removedNames, ...active.filter(({ kind }) => kind === 'name').map(row => row.name_key)],
    removedLines: [...removedLines, ...db.removed_lines.filter(row => row.user_id === id).map(row => ({ lineId: row.line_id, textKey: row.text_key }))],
  };
}

/**
 * Tables and functions in memory, the way the real database keeps them. `accounts` maps a token to an account ID.
 * A name in `failing` answers with that error, one in `lost` does so after it ran, and one in `held` waits for that
 * promise. `calls` lists every request,
 * `alertErrors` what was stored after each alert email, and `deletedClips` what was deleted from Storage.
 */
function safetyDatabase(accounts = {}) {
  const db = {
    rooms: [], room_players: [], room_lines: [], room_voice_sessions: [], player_reports: [], user_profiles: [],
    moderators: [], moderator_log: [], player_restrictions: [], removed_lines: [], user_avatar_taunts: [], report_alerts: [],
    safety: {}, failing: {}, lost: {}, held: {}, calls: [], alertErrors: [], deletedClips: [],
  };
  const functions = {
    player_safety: ({ p_player_ids: ids }) => Object.fromEntries(ids.map(id => [id, _safetyOf(db, id)])),
    apply_moderation: args => _applyModeration(db, args),
    merge_guest_safety({ p_guest_id: guest, p_account_id: account }) {
      for (const row of db.player_restrictions.filter(({ player_id: id }) => id === guest)) {
        db.player_restrictions.push({ ...row, id: randomUUID(), player_id: account });
      }
      return null;
    },
    save_safety_answer({ p_user_id: id, p_age_group: ageGroup, p_rules_version: rulesVersion }) {
      Object.assign(db.safety[id], { ageGroup, rulesVersion });
      return null;
    },
    record_room_players({ p_room_id, p_room_code, p_players }) {
      for (const { playerId, isGuest, displayName } of p_players) {
        db.room_players.push({
          room_id: p_room_id, room_code: p_room_code, player_id: playerId, is_guest: isGuest, display_name: displayName,
          last_seen_at: new Date().toISOString(),
        });
      }
      return null;
    },
    submit_player_report({ p_report: report }) {
      const isSame = other => ['reporterId', 'reportedId', 'kind', 'subjectKey'].every(key => other[key] === report[key]);
      if (db.player_reports.some(other => _isOpen(other) && isSame(other))) return 'duplicate';
      db.player_reports.push(_json(report));
      return 'created';
    },
    claim_report_alert: () => db.player_reports.length,
    finish_report_alert({ p_error: error }) {
      db.alertErrors.push(error);
      return null;
    },
    save_game_update({ p_room_id, p_generation, p_sequence, p_event, p_checkpoint, p_status }) {
      const room = db.rooms.find(({ id }) => id === p_room_id);
      Object.assign(room, { status: p_status, game_generation: p_generation, game_start_id: null, game_sequence: p_sequence });
      if (p_checkpoint) Object.assign(room, { game_state: _json(p_checkpoint), checkpoint_sequence: p_sequence, game_updates: [] });
      else room.game_updates.push({ sequence: p_sequence, event: _json(p_event) });
      return null;
    },
  };
  functions.complete_game_update = functions.save_game_update;

  async function _answer(name, run) {
    db.calls.push(name);
    await db.held[name];
    if (name in db.failing) return { data: null, error: db.failing[name] };
    try {
      const data = _json(run());
      return name in db.lost ? { data: null, error: db.lost[name] } : { data, error: null };
    } catch (error) {
      if (!error.code) throw error;
      return { data: null, error };
    }
  }

  db.rpc = (name, args) => {
    const reply = _answer(name, () => functions[name]?.(args) ?? null);
    return Object.assign(reply, { abortSignal: () => reply });
  };
  db.from = (table) => {
    const filters = [];
    const sorts = [];
    let changes;
    let max = Infinity;
    const run = () => _answer(table, () => {
      const all = table === 'player_reports' ? db.player_reports.map(_reportRow) : db[table] ?? [];
      const rows = all.filter(row => filters.every(matches => matches(row)));
      for (const row of rows) Object.assign(row, changes);
      return rows.toSorted((a, b) => _compare(a, b, sorts)).slice(0, max);
    });
    const _where = matches => { filters.push(matches); return query; };
    const query = {
      eq: (column, value) => _where(row => _valueIn(row, column) === (value ?? null)),
      gte: (column, value) => _where(row => row[column] >= value),
      in: (column, values) => _where(row => values.includes(row[column])),
      ilike: (column, pattern) => _where(row => row[column].toLowerCase() === pattern.toLowerCase()),
      order: (column, { ascending = true } = {}) => { sorts.push({ column, ascending }); return query; },
      is: (column, value) => _where(row => (row[column] ?? null) === value),
      limit: (count) => { max = count; return query; },
      update: (values) => { changes = values; return query; },
      upsert: (row) => { (db[table] ??= []).push(row); return query; },
      maybeSingle: async () => {
        const { data, error } = await run();
        return { data: data?.[0] ?? null, error };
      },
      then: (resolve, reject) => run().then(resolve, reject),
    };
    for (const method of ['select', 'or', 'not', 'range', 'abortSignal']) query[method] = () => query;
    return query;
  };
  db.storage = { from: bucket => ({
    getPublicUrl: path => ({ data: { publicUrl: `https://media.example/${bucket}/${path}` } }),
    remove: paths => _answer('storage', () => db.deletedClips.push(...paths)),
  }) };
  db.auth = { getUser: async token => accounts[token]
    ? { data: { user: { id: accounts[token], user_metadata: {} } }, error: null }
    : { data: { user: null }, error: { status: 401 } } };
  return db;
}

module.exports = { safetyDatabase };

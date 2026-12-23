'use strict';

const NOTHING_SAVED = {
  ageGroup: null, rulesVersion: null, answeredAt: null, restrictions: [], removedNames: [], removedLines: [], blocked: [],
};

const _json = value => JSON.parse(JSON.stringify(value));

// Reports are kept as they were sent, with a status only once a moderator closed them.
const _isOpen = ({ status = 'open' }) => status === 'open';
const _reportRow = ({ reporterId, reportedId, kind, subjectKey, status = 'open' }) => ({
  reporter_id: reporterId, reported_id: reportedId, kind, subject_key: subjectKey, status,
});

function _compare(a, b, sorts) {
  for (const { column, ascending } of sorts) {
    if (a[column] !== b[column]) return (a[column] < b[column] ? -1 : 1) * (ascending ? 1 : -1);
  }
  return 0;
}

/**
 * Tables and functions in memory, the way the real database keeps them. `accounts` maps a token to an account ID.
 * A name in `failing` answers with that error, and one in `held` waits for that promise. `calls` lists every request,
 * and `alertErrors` what was stored after each alert email.
 */
function safetyDatabase(accounts = {}) {
  const db = {
    rooms: [], room_players: [], room_lines: [], room_voice_sessions: [], player_reports: [], user_profiles: [],
    safety: {}, failing: {}, held: {}, calls: [], alertErrors: [],
  };
  const functions = {
    player_safety: ({ p_player_ids: ids }) => Object.fromEntries(ids.map(id => [id, { ...NOTHING_SAVED, ...db.safety[id] }])),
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
    save_game_update({ p_generation, p_sequence, p_checkpoint, p_status }) {
      Object.assign(db.rooms[0], { status: p_status, game_generation: p_generation, game_start_id: null, game_sequence: p_sequence });
      if (p_checkpoint) Object.assign(db.rooms[0], { game_state: _json(p_checkpoint), checkpoint_sequence: p_sequence });
      return null;
    },
  };

  async function _answer(name, run) {
    db.calls.push(name);
    await db.held[name];
    return name in db.failing ? { data: null, error: db.failing[name] } : { data: _json(run()), error: null };
  }

  db.rpc = (name, args) => {
    const reply = _answer(name, () => functions[name]?.(args) ?? null);
    return Object.assign(reply, { abortSignal: () => reply });
  };
  db.from = (table) => {
    const filters = [];
    const sorts = [];
    let changes;
    const run = () => _answer(table, () => {
      const all = table === 'player_reports' ? db.player_reports.map(_reportRow) : db[table] ?? [];
      const rows = all.filter(row => filters.every(matches => matches(row)));
      for (const row of rows) Object.assign(row, changes);
      return rows.toSorted((a, b) => _compare(a, b, sorts));
    });
    const _where = matches => { filters.push(matches); return query; };
    const query = {
      eq: (column, value) => _where(row => (row[column] ?? null) === (value ?? null)),
      gte: (column, value) => _where(row => row[column] >= value),
      in: (column, values) => _where(row => values.includes(row[column])),
      ilike: (column, pattern) => _where(row => row[column].toLowerCase() === pattern.toLowerCase()),
      order: (column, { ascending = true } = {}) => { sorts.push({ column, ascending }); return query; },
      update: (values) => { changes = values; return query; },
      maybeSingle: async () => {
        const { data, error } = await run();
        return { data: data?.[0] ?? null, error };
      },
      then: (resolve, reject) => run().then(resolve, reject),
    };
    for (const method of ['select', 'or', 'not', 'is', 'range', 'limit', 'abortSignal']) query[method] = () => query;
    return query;
  };
  db.storage = { from: bucket => ({ getPublicUrl: path => ({ data: { publicUrl: `https://media.example/${bucket}/${path}` } }) }) };
  db.auth = { getUser: async token => accounts[token]
    ? { data: { user: { id: accounts[token], user_metadata: {} } }, error: null }
    : { data: { user: null }, error: { status: 401 } } };
  return db;
}

module.exports = { safetyDatabase };

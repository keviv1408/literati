const http = require('node:http');
const { randomUUID } = require('node:crypto');

const PORT = 54321;
const ROOM_COLUMNS = [
  'id', 'code', 'invite_code', 'spectator_token', 'host_user_id', 'host_guest_id', 'player_count',
  'card_removal_variant', 'memory_hints_enabled', 'voice_enabled', 'status', 'game_state', 'is_matchmaking', 'legacy_public_code', 'created_at', 'updated_at',
  'game_start_id', 'game_generation', 'game_sequence', 'checkpoint_sequence', 'game_write_id',
];
const COLUMNS = {
  rooms: ROOM_COLUMNS,
  player_blocks: ['blocker_id', 'blocked_id', 'blocker_is_guest', 'known_name', 'created_at', 'copied_to', 'merged'],
  room_players: ['room_id', 'room_code', 'player_id', 'is_guest', 'display_name', 'first_seen_at', 'last_seen_at'],
  room_lines: ['room_id', 'generation', 'player_id', 'line_id', 'avatar_id', 'outcome', 'text', 'recorded_at'],
  player_reports: [
    'id', 'reporter_id', 'reporter_is_guest', 'reported_id', 'reported_is_guest', 'kind', 'reason', 'note', 'room_id', 'room_code',
    'subject_key', 'evidence', 'status', 'created_at', 'closed_at', 'closed_by',
  ],
};
const REPORT_KINDS = ['name', 'line', 'voice', 'other'];
const REPORT_REASONS = ['harassment', 'hate', 'threats', 'sexual', 'personal_info', 'other'];
const STATUSES = ['waiting', 'starting', 'in_progress', 'completed', 'cancelled', 'abandoned'];
const VARIANTS = ['remove_2s', 'remove_7s', 'remove_8s'];
const NULLABLE = ['spectator_token', 'host_user_id', 'host_guest_id', 'game_state', 'game_start_id', 'game_generation', 'game_write_id'];
const NOT_NULL = ROOM_COLUMNS.filter((c) => !NULLABLE.includes(c));
const UPDATES = 'game_updates(sequence,event)';
const UNIQUE = ['id', 'code', 'invite_code', 'spectator_token'];
const UUID_COLUMNS = ['id', 'host_user_id', 'host_guest_id', 'game_start_id', 'game_generation', 'game_write_id'];
const SAFETY_IDS = ['blocker_id', 'blocked_id', 'room_id', 'generation', 'player_id', 'line_id', 'reporter_id', 'reported_id', 'closed_by'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SINGLE = 'application/vnd.pgrst.object+json';
const PREFER = ['return=representation', 'return=minimal', 'missing=default'];

function _error(status, code, message, details = null) {
  return Object.assign(new Error(message), { status, body: { code, details, hint: null, message } });
}

function _unknown(what) {
  return _error(501, 'STANDIN', `the stand-in does not serve ${what}`);
}

function _column(table, name) {
  if (!COLUMNS[table].includes(name)) throw _error(400, '42703', `column ${table}.${name} does not exist`);
  return name;
}

function _requireUuid(value) {
  if (!UUID.test(value)) throw _error(400, '22P02', `invalid input syntax for type uuid: "${value}"`);
}

/** Like Postgres, which reads every ID before it looks for missing values. */
function _requireValues(table, row, columns) {
  for (const c of SAFETY_IDS) if (row[c] != null) _requireUuid(row[c]);
  const missing = columns.find((c) => row[c] == null);
  if (missing) throw _error(400, '23502', `null value in column "${missing}" of relation "${table}" violates not-null constraint`);
}

function _text(value) {
  if (value === null) return null;
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function _filter(column, expr) {
  const [, op, arg] = /^([a-z]+)\.(.*)$/s.exec(expr) ?? [];
  const isId = UUID_COLUMNS.includes(column) || SAFETY_IDS.includes(column);
  if (op === 'eq') {
    if (isId) _requireUuid(arg);
    return (row) => _text(row[column]) === arg;
  }
  if (op === 'gte' && column.endsWith('_at')) return (row) => Date.parse(row[column]) >= Date.parse(arg);
  if (op === 'in' && /^\(.*\)$/s.test(arg)) {
    const values = [...arg.slice(1, -1).matchAll(/"([^"]*)"|([^,]+)/g)].map((m) => m[1] ?? m[2]);
    if (isId) values.forEach(_requireUuid);
    return (row) => values.includes(_text(row[column]));
  }
  throw _unknown(`the filter ${column}=${op}`);
}

function _query(table, url, method) {
  const known = COLUMNS[table];
  const q = { columns: known, filters: [], order: [], limit: null };
  for (const [key, value] of url.searchParams) {
    if (key === 'select') {
      const columns = value.split(/,(?![^()]*\))/);
      q.columns = columns.flatMap((column) => {
        if (column === '*') return known;
        return table === 'rooms' && column === UPDATES ? UPDATES : _column(table, column);
      });
    } else if (key === 'limit' && method === 'GET') q.limit = Number(value);
    else if (key === 'order' && method === 'GET') {
      q.order = value.split(',').map((term) => {
        const [column, dir, ...rest] = term.split('.');
        if (!['asc', 'desc'].includes(dir) || rest.length) throw _unknown(`the order ${term}`);
        return { column: _column(table, column), desc: dir === 'desc' };
      });
    } else if (known.includes(key) && method !== 'POST') q.filters.push(_filter(key, value));
    else throw _unknown(`the parameter ${key} on ${method}`);
  }
  return q;
}

// Postgres sorts nulls as larger than any value: last ascending, first descending.
function _compare(a, b) {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}

function createStandin() {
  const rows = [];
  const tables = { rooms: rows, player_blocks: [], room_players: [], room_lines: [], player_reports: [] };
  const updates = new Map();
  const guestFinishes = new Map();
  const tauntSnapshots = new Map();
  const unknown = [];
  const refused = [];
  let lastStamp = 0;
  let stall;

  // Postgres stamps in microseconds; whole milliseconds would tie on back-to-back writes.
  function _now() {
    lastStamp = Math.max(Date.now(), lastStamp + 1);
    return new Date(lastStamp).toISOString();
  }

  function _checkKeys(table, values) {
    if (values === null || typeof values !== 'object' || Array.isArray(values)) {
      throw _error(400, 'PGRST102', 'Empty or invalid json');
    }
    for (const key of Object.keys(values)) {
      if (!COLUMNS[table].includes(key)) {
        throw _error(400, 'PGRST204', `Could not find the '${key}' column of '${table}' in the schema cache`);
      }
    }
  }

  function _checkRow(row, others) {
    for (const c of UUID_COLUMNS) {
      if (row[c] !== null && !UUID.test(row[c])) throw _error(400, '22P02', `invalid input syntax for type uuid in ${c}`);
    }
    if (row.status !== null && !STATUSES.includes(row.status)) {
      throw _error(400, '22P02', `invalid input value for enum room_status: "${row.status}"`);
    }
    if (row.card_removal_variant !== null && !VARIANTS.includes(row.card_removal_variant)) {
      throw _error(400, '22P02', `invalid input value for enum card_removal_variant: "${row.card_removal_variant}"`);
    }
    for (const c of NOT_NULL) {
      if (row[c] === null) throw _error(400, '23502', `null value in column "${c}" of relation "rooms" violates not-null constraint`);
    }
    if (![6, 8].includes(Number(row.player_count))) {
      throw _error(400, '23514', 'new row for relation "rooms" violates check constraint "rooms_player_count_check"');
    }
    if (row.host_user_id !== null && row.host_guest_id !== null) {
      throw _error(400, '23514', 'new row for relation "rooms" violates check constraint "rooms_one_host_kind"');
    }
    for (const c of UNIQUE) {
      if (row[c] !== null && others.some((o) => o[c] === row[c])) {
        throw _error(409, '23505', `duplicate key value violates unique constraint on rooms.${c}`, `Key (${c}) already exists.`);
      }
    }
  }

  function _insert(body) {
    const created = [];
    for (const values of Array.isArray(body) ? body : [body]) {
      _checkKeys('rooms', values);
      const stamp = _now();
      const row = {
        ...Object.fromEntries(ROOM_COLUMNS.map((c) => [c, null])),
        id: randomUUID(), status: 'waiting', game_sequence: 0, checkpoint_sequence: 0,
        is_matchmaking: false, legacy_public_code: false, memory_hints_enabled: true, voice_enabled: false, created_at: stamp, updated_at: stamp,
        ...values,
      };
      _checkRow(row, [...rows, ...created]);
      created.push(row);
    }
    rows.push(...created);
    return created;
  }

  function _update(body, q) {
    _checkKeys('rooms', body);
    const targets = rows.filter((row) => q.filters.every((f) => f(row)));
    const stamp = _now();
    // The table's trigger sets updated_at on every update, whatever the request says.
    const next = targets.map((row) => ({ ...row, ...body, updated_at: stamp }));
    next.forEach((row, i) => _checkRow(row, rows.filter((o) => o !== targets[i])));
    targets.forEach((row, i) => Object.assign(row, next[i]));
    return targets;
  }

  function _select(table, q) {
    const found = tables[table].filter((row) => q.filters.every((f) => f(row)));
    found.sort((a, b) => {
      for (const { column, desc } of q.order) {
        const order = _compare(a[column], b[column]);
        if (order) return desc ? -order : order;
      }
      return 0;
    });
    return q.limit === null ? found : found.slice(0, q.limit);
  }

  function _body(raw) {
    try {
      return JSON.parse(raw);
    } catch {
      throw _error(400, 'PGRST102', 'Empty or invalid json');
    }
  }

  function _rooms(req, url, raw) {
    const { method } = req;
    if (!['GET', 'POST', 'PATCH'].includes(method)) throw _unknown('this method');
    const prefer = (req.headers.prefer ?? '').split(',').map((p) => p.trim()).filter(Boolean);
    for (const p of prefer) if (!PREFER.includes(p)) throw _unknown(`Prefer: ${p}`);
    const q = _query('rooms', url, method);
    let found;
    if (method === 'GET') found = _select('rooms', q);
    else if (method === 'POST') found = _insert(_body(raw));
    else found = _update(_body(raw), q);

    const ok = method === 'POST' ? 201 : 200;
    if (method !== 'GET' && !prefer.includes('return=representation')) return [method === 'POST' ? 201 : 204];
    const data = found.map((row) => Object.fromEntries(q.columns.map((column) =>
      column === UPDATES ? ['game_updates', updates.get(row.id) ?? []] : [column, row[column]],
    )));
    if (!(req.headers.accept ?? '').includes(SINGLE)) return [ok, data];
    if (data.length !== 1) {
      throw _error(406, 'PGRST116', 'Cannot coerce the result to a single JSON object', `The result contains ${data.length} rows`);
    }
    return [ok, data[0]];
  }

  /** A new time in the form that Postgres prints. */
  function _stamp() {
    return _now().replace('Z', '+00:00');
  }

  function _saveBlock(values) {
    _checkKeys('player_blocks', values);
    const block = { created_at: _stamp(), copied_to: [], merged: false, ...values };
    _requireValues('player_blocks', block, COLUMNS.player_blocks);
    if (block.blocker_id === block.blocked_id) {
      throw _error(400, '23514', 'new row for relation "player_blocks" violates check constraint "player_blocks_check"');
    }
    const blocks = tables.player_blocks;
    if (!blocks.some((row) => row.blocker_id === block.blocker_id && row.blocked_id === block.blocked_id)) blocks.push(block);
  }

  /** The safety tables, only in the forms that the backend uses. */
  function _safetyTable(table, { method, headers }, url, raw) {
    const isUpsert = table === 'player_blocks' && method === 'POST' &&
      url.searchParams.size === 1 && url.searchParams.get('on_conflict') === 'blocker_id,blocked_id';
    if (!isUpsert && method !== 'GET' && !(table === 'player_blocks' && method === 'DELETE')) throw _unknown('this change');
    if ((headers.prefer ?? '') !== (isUpsert ? 'resolution=ignore-duplicates' : '')) throw _unknown(`Prefer: ${headers.prefer}`);
    if ((headers.accept ?? '').includes(SINGLE)) throw _unknown('a single object here');
    if (isUpsert) {
      _saveBlock(_body(raw));
      return [201];
    }
    const q = _query(table, url, method);
    if (method === 'GET') {
      return [200, _select(table, q).map((row) => Object.fromEntries(q.columns.map((column) => [column, row[column]])))];
    }
    if (!q.filters.length) throw _unknown('a delete without a filter');
    tables[table] = tables[table].filter((row) => !q.filters.every((f) => f(row)));
    return [204];
  }

  function _recordPlayers({ p_room_id: roomId, p_room_code: roomCode, p_players: players }) {
    const stamp = _stamp();
    _requireUuid(roomId);
    // A bot's ID is not a UUID.
    const seats = players.filter((player) => UUID.test(player.playerId)).map(({ playerId, displayName, isGuest }) => ({
      room_id: roomId, room_code: roomCode, player_id: playerId, is_guest: isGuest, display_name: displayName,
      first_seen_at: stamp, last_seen_at: stamp,
    }));
    for (const seat of seats) _requireValues('room_players', seat, COLUMNS.room_players);
    for (const seat of seats) {
      const saved = tables.room_players.find((row) =>
        ['room_id', 'player_id', 'display_name'].every((column) => row[column] === seat[column]));
      if (saved) saved.last_seen_at = stamp;
      else tables.room_players.push(seat);
    }
    return [204];
  }

  function _submitReport(report) {
    if (!report.reporterId) throw _error(400, '22023', 'A report needs a reporter');
    const row = {
      id: randomUUID(), reporter_id: report.reporterId, reporter_is_guest: report.reporterIsGuest, reported_id: report.reportedId,
      reported_is_guest: report.reportedIsGuest, kind: report.kind, reason: report.reason, note: report.note ?? null,
      room_id: report.roomId ?? null, room_code: report.roomCode ?? null, subject_key: report.subjectKey, evidence: report.evidence ?? {},
      status: 'open', created_at: _stamp(), closed_at: null, closed_by: null,
    };
    _requireValues('player_reports', row, ['reporter_is_guest', 'reported_id', 'reported_is_guest', 'kind', 'reason', 'subject_key']);
    if (!REPORT_KINDS.includes(row.kind) || !REPORT_REASONS.includes(row.reason) || [...(row.note ?? '')].length > 500) {
      throw _error(400, '23514', 'new row for relation "player_reports" violates check constraint');
    }
    const isOpen = tables.player_reports.some((other) =>
      ['reporter_id', 'reported_id', 'kind', 'subject_key', 'status'].every((column) => other[column] === row[column]));
    if (isOpen) return 'duplicate';
    tables.player_reports.push(row);
    return 'created';
  }

  function _saveGameUpdate({
    p_room_id: roomId, p_generation: generation, p_sequence: sequence, p_write_id: writeId,
    p_checkpoint: checkpoint, p_event: event, p_status: status,
  }) {
    const room = rows.find((row) => row.id === roomId);
    if (!room) throw _error(400, 'P0002', 'unknown game room');
    if (!UUID.test(generation) || !UUID.test(writeId) || !Number.isInteger(sequence) || sequence < 0 ||
        !['in_progress', 'completed', 'abandoned'].includes(status) || (checkpoint == null) === (event == null) ||
        (status !== 'in_progress' && !checkpoint)) {
      throw _error(400, 'P0001', 'Invalid game update');
    }
    if (room.game_generation === generation && room.game_sequence === sequence &&
        room.game_write_id === writeId && room.status === status) return [204];

    if (sequence === 0) {
      if (room.status !== 'starting' || room.game_start_id !== generation || room.game_generation === generation ||
          !checkpoint || status !== 'in_progress') {
        throw _error(400, 'P0001', 'Game start claim has changed');
      }
    } else {
      if (room.status !== 'in_progress' || room.game_sequence + 1 !== sequence) {
        throw _error(400, 'P0001', 'Game update is out of order or the room is closed');
      }
      if (room.game_generation === null && (!checkpoint || !room.game_state || generation !== room.id)) {
        throw _error(400, 'P0001', 'Game update does not match the legacy snapshot');
      }
      if (room.game_generation !== null && room.game_generation !== generation) {
        throw _error(400, 'P0001', 'Game generation has changed');
      }
    }
    if (checkpoint) {
      if (checkpoint.status !== (status === 'in_progress' ? 'active' : status)) {
        throw _error(400, 'P0001', 'Checkpoint status does not match the room');
      }
      const previousHost = room.host_user_id ?? room.host_guest_id;
      if (room.status === 'in_progress' && status === 'in_progress' && checkpoint.hostPlayerId &&
          previousHost !== checkpoint.hostPlayerId && checkpoint.players?.some(seat => seat.playerId === previousHost && seat.abandoned)) {
        const next = checkpoint.players.find(seat => seat.playerId === checkpoint.hostPlayerId && !seat.abandoned);
        if (!next) throw _error(400, 'P0002', 'Missing successor');
        room.host_guest_id = next.isGuest ? next.playerId : null;
        room.host_user_id = next.isGuest ? null : next.playerId;
      }
      room.game_start_id = null;
      room.game_state = checkpoint;
      room.checkpoint_sequence = sequence;
      updates.delete(room.id);
    } else {
      if (!updates.has(room.id)) updates.set(room.id, []);
      updates.get(room.id).push({ sequence, event });
    }
    Object.assign(room, {
      game_generation: generation, game_sequence: sequence, game_write_id: writeId, status, updated_at: _now(),
    });
    return [204];
  }

  function _route(req, url, raw) {
    const line = `${req.method} ${url.pathname}`;
    if (line === 'GET /__standin/report') return [200, { unknown, refused }];
    if (line === 'POST /__standin/stall') {
      if (stall) throw _error(409, 'STALL', 'Already armed');
      let release;
      const resumed = new Promise(resolve => { release = resolve; });
      stall = { room: _body(raw).roomCode, committed: false, blockedReads: 0, resumed, release };
      return [204];
    }
    if (line === 'GET /__standin/stall') return [200, { committed: stall?.committed, blockedReads: stall?.blockedReads }];
    if (line === 'DELETE /__standin/stall') {
      stall?.release();
      stall = undefined;
      return [204];
    }
    // auth-js turns a 401 with a JSON body into an error at once; GoTrue's own shape.
    if (line === 'GET /auth/v1/user') return [401, { code: 401, error_code: 'bad_jwt', msg: 'invalid JWT' }];
    if (line === 'GET /rest/v1/reward_catalog') {
      if (url.searchParams.get('select') !== 'id,kind,games' || url.searchParams.get('order') !== 'games.asc')
        throw _unknown('this reward catalog query');
      return [200, [
        { id: 'impossible-hotel', kind: 'deck', games: 1 },
        { id: 'last-train-home', kind: 'deck', games: 3 },
        { id: 'avatar-13', kind: 'avatar', games: 5 },
        { id: 'monsoon-matchbox', kind: 'deck', games: 10 },
        { id: 'avatar-14', kind: 'avatar', games: 15 },
        { id: 'museum-of-small-disasters', kind: 'deck', games: 25 },
        { id: 'saturday-morning', kind: 'deck', games: 30 },
        { id: 'avatar-15', kind: 'avatar', games: 40 },
        { id: 'one-square-of-garden', kind: 'deck', games: 50 },
        { id: 'avatar-16', kind: 'avatar', games: 60 },
      ]];
    }
    if (line === 'GET /rest/v1/reward_finishes') {
      const query = url.searchParams;
      const columns = query.get('select');
      const filter = columns === 'seat_player_id,receipt' ? 'match_generation' : 'seat_player_id';
      const value = query.get(filter);
      if (!['seat_player_id,receipt', 'receipt,match_generation'].includes(columns) ||
          !value?.startsWith('eq.') || !UUID.test(value.slice(3)) ||
          query.get('receipt') !== 'not.is.null' || query.get('redeemed_by') !== 'is.null')
        throw _unknown('this guest finish query');
      const found = [...guestFinishes.values()].flat().filter(row => row[filter] === value.slice(3));
      return [200, found.map(row => Object.fromEntries(columns.split(',').map(column => [column, row[column]])))];
    }
    if (line === 'POST /rest/v1/rpc/capture_game_taunts') {
      const { p_room_id, p_generation, p_recordings } = _body(raw);
      if (!UUID.test(p_room_id) || !UUID.test(p_generation)) throw _error(400, '22P02', 'Invalid room or generation');
      const room = rows.find(row => row.id === p_room_id);
      if (room?.status !== 'in_progress' || room.game_generation !== p_generation) return [200, null];
      if (tauntSnapshots.get(p_room_id)?.generation !== p_generation) {
        if (!Array.isArray(p_recordings)) throw _error(400, '23514', 'Expected an array of recordings');
        tauntSnapshots.set(p_room_id, { generation: p_generation, recordings: p_recordings });
      }
      return [200, tauntSnapshots.get(p_room_id).recordings];
    }
    if (line === 'GET /rest/v1/game_taunt_snapshots') {
      const query = url.searchParams;
      const roomId = query.get('room_id'), generation = query.get('generation');
      if (query.get('select') !== 'recordings' || !roomId?.startsWith('eq.') || !UUID.test(roomId.slice(3)) ||
          !generation?.startsWith('eq.') || !UUID.test(generation.slice(3)))
        throw _unknown('this taunt snapshot query');
      const snapshot = tauntSnapshots.get(roomId.slice(3));
      return [200, snapshot?.generation === generation.slice(3) ? [{ recordings: snapshot.recordings }] : []];
    }
    if (line === 'POST /rest/v1/rpc/player_safety') {
      const { p_player_ids: ids } = _body(raw);
      ids.forEach(_requireUuid);
      return [200, Object.fromEntries(ids.map(id => [id, {
        ageGroup: null, rulesVersion: null, answeredAt: null, restrictions: [], removedNames: [], removedLines: [],
        blocked: tables.player_blocks.filter(block => block.blocker_id === id).map(block => block.blocked_id),
      }]))];
    }
    if (line === 'POST /rest/v1/rpc/record_room_players') return _recordPlayers(_body(raw));
    if (line === 'POST /rest/v1/rpc/submit_player_report') return [200, _submitReport(_body(raw).p_report)];
    if (line === 'POST /rest/v1/rpc/purge_player_safety') return [204];
    if (line === 'POST /rest/v1/rpc/mark_stale_games_abandoned') return [200, 0];
    if (line === 'POST /rest/v1/rpc/close_game_rematch' || line === 'POST /rest/v1/rpc/approve_game_rematch') {
      const { p_room_id, p_round_id, p_votes } = _body(raw);
      const row = rows.find(room => room.id === p_room_id && room.status === 'completed');
      if (!row?.game_state?.rematchWindow || row.game_state.rematchWindow.roundId !== p_round_id) return [200, false];
      if (line === 'POST /rest/v1/rpc/approve_game_rematch') row.game_state.rematchWindow.approvedVotes = p_votes;
      else delete row.game_state.rematchWindow;
      return [200, true];
    }
    if (line === 'POST /rest/v1/rpc/complete_game_update') {
      const update = _body(raw);
      if (update.p_status !== 'completed') throw _error(400, 'P0001', 'Expected a completed game');
      const result = _saveGameUpdate(update);
      if (!guestFinishes.has(update.p_generation)) {
        const guests = (update.p_checkpoint.players ?? []).filter(seat => seat.isGuest && UUID.test(seat.playerId) &&
          seat.role !== 'spectator' && seat.isSpectator !== true);
        guestFinishes.set(update.p_generation, guests.map(seat => ({
          match_generation: update.p_generation, seat_player_id: seat.playerId, receipt: randomUUID(),
        })));
      }
      return result;
    }
    if (line === 'POST /rest/v1/rpc/save_game_update') return _saveGameUpdate(_body(raw));
    if (url.pathname === '/rest/v1/rooms') return _rooms(req, url, raw);
    const table = url.pathname.replace('/rest/v1/', '');
    if (Object.hasOwn(tables, table)) return _safetyTable(table, req, url, raw);
    throw _unknown('this route');
  }

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    try {
      for await (const chunk of req) chunks.push(chunk);
    } catch {
      // The client died mid-request (a backend SIGKILL): Postgres would never see the statement.
      return;
    }
    const url = new URL(req.url, 'http://standin');
    let reply;
    try {
      if (stall?.committed && url.pathname.startsWith('/rest/v1/')) {
        if (req.method === 'GET') stall.blockedReads++;
        await stall.resumed;
        if (res.destroyed) return;
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      reply = _route(req, url, raw);
      if (stall && !stall.committed && url.pathname === '/rest/v1/rpc/save_game_update') {
        const update = _body(raw);
        const room = rows.find(row => row.id === update.p_room_id);
        if (room?.code === stall.room && (update.p_event?.moves?.length || update.p_checkpoint?.moveHistory?.length)) {
          stall.committed = true;
          // Lose the acknowledgement after commit, even if recovery begins before the writer times out.
          await stall.resumed;
          res.destroy();
          return;
        }
      }
    } catch (err) {
      const status = err.status ?? 500;
      // The path only: query strings can hold credentials.
      const line = `${req.method} ${url.pathname}: ${err.message}`;
      if (status === 501) unknown.push(line);
      else if (status === 400 || status === 500) refused.push(line);
      reply = [status, err.body ?? { code: 'STANDIN', details: null, hint: null, message: err.message }];
    }
    const [status, data] = reply;
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(data === undefined ? '' : JSON.stringify(data));
  });

  return { server, rows, unknown, refused };
}

module.exports = { createStandin, ROOM_COLUMNS };

if (require.main === module) {
  createStandin().server.listen(PORT, '127.0.0.1', () => console.log('standin ready'));
}

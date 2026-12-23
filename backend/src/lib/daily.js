'use strict';

const { getSupabaseClient } = require('../db/supabase');

const DAILY_API_BASE_URL = 'https://api.daily.co/v1';
const DAILY_REQUEST_TIMEOUT_MS = 5000;
// Only Daily's own servers can keep one player's audio from another, so a call never runs directly between the players.
const ROOM_PROPERTIES = { enforce_unique_user_ids: true, enable_adaptive_simulcast: true, sfu_switchover: 0.5 };

/** @type {Map<string, { name: string, url: string }>} */
const roomCache = new Map();

class DailyRequestError extends Error {
  constructor(message, statusCode = 500, details, upstreamStatus) {
    super(message);
    this.name = 'DailyRequestError';
    this.statusCode = statusCode;
    this.details = details;
    this.upstreamStatus = upstreamStatus;
  }
}

function normalizeDailyDomain(domain) {
  return String(domain || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
}

function getConfig() {
  const apiKey = process.env.DAILY_API_KEY;
  const domain = normalizeDailyDomain(process.env.DAILY_DOMAIN);

  if (!apiKey || !domain) {
    throw new DailyRequestError(
      'Voice is unavailable because Daily is not configured on the server.',
      503,
    );
  }

  return { apiKey, domain };
}

async function parseResponseBody(response) {
  const contentType = response.headers.get('content-type') || '';

  if (contentType.includes('application/json')) {
    try {
      return await response.json();
    } catch {
      return null;
    }
  }

  try {
    return await response.text();
  } catch {
    return null;
  }
}

async function dailyFetch(path, init = {}) {
  const { apiKey } = getConfig();
  const timeout = AbortSignal.timeout(DAILY_REQUEST_TIMEOUT_MS);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  let response;
  let body;
  try {
    response = await fetch(`${DAILY_API_BASE_URL}${path}`, {
      ...init,
      signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...(init.headers || {}),
      },
    });
    body = await parseResponseBody(response);
    signal.throwIfAborted();
  } catch (error) {
    throw new DailyRequestError('The voice provider is temporarily unavailable.', 503, error);
  }

  if (!response.ok) {
    const statusCode = response.status === 503 ? 503 : 502;
    throw new DailyRequestError('The voice provider rejected the request.', statusCode, body, response.status);
  }

  return body;
}

/** Null for a room that Daily does not have. */
async function _roomFetch(roomName, action = '', body) {
  try {
    return await dailyFetch(`/rooms/${encodeURIComponent(roomName)}${action}`, {
      method: body ? 'POST' : 'GET',
      ...(body && { body: JSON.stringify(body) }),
    });
  } catch (error) {
    if (error.upstreamStatus === 404) {
      return null;
    }
    throw error;
  }
}

function buildRoomUrl(roomName) {
  const { domain } = getConfig();
  return `https://${domain}/${roomName}`;
}

function toCachedRoom(room) {
  return {
    name: room.name,
    url: room.url || buildRoomUrl(room.name),
  };
}

async function createRoom(roomName) {
  const room = await dailyFetch('/rooms', {
    method: 'POST',
    body: JSON.stringify({
      name: roomName,
      privacy: 'private',
      properties: {
        ...ROOM_PROPERTIES,
        enable_chat: false,
        enable_people_ui: false,
        enable_prejoin_ui: false,
        enable_screenshare: false,
      },
    }),
  });

  return toCachedRoom(room);
}

async function _configureExistingRoom(room) {
  const { enforce_unique_user_ids: isUnique, enable_adaptive_simulcast: isOnServers } = room.config ?? {};
  // Daily never returns sfu_switchover.
  if (room.privacy === 'private' && isUnique === true && isOnServers === true) {
    return toCachedRoom(room);
  }

  const updatedRoom = await dailyFetch(`/rooms/${encodeURIComponent(room.name)}`, {
    method: 'POST',
    body: JSON.stringify({
      privacy: 'private',
      properties: ROOM_PROPERTIES,
    }),
  });
  return toCachedRoom(updatedRoom);
}

async function ensureRoom(roomName) {
  const [roomCode] = roomName.split('-');
  const cachedRoom = roomCache.get(roomCode);
  if (cachedRoom?.name === roomName) return cachedRoom;

  const existingRoom = await _roomFetch(roomName);

  if (existingRoom) {
    const cached = await _configureExistingRoom(existingRoom);
    roomCache.set(roomCode, cached);
    return cached;
  }

  try {
    const createdRoom = await createRoom(roomName);
    roomCache.set(roomCode, createdRoom);
    return createdRoom;
  } catch (error) {
    // Two players can race on first join. If another request created the room
    // after our GET but before our POST, re-fetch and continue.
    if (error.upstreamStatus === 409) {
      const room = await _roomFetch(roomName);
      if (room) {
        const cached = await _configureExistingRoom(room);
        roomCache.set(roomCode, cached);
        return cached;
      }
    }
    throw error;
  }
}

async function _reserveVoiceWindow(userId, roomCode) {
  const { data, error } = await getSupabaseClient().rpc('reserve_metered_voice_window', {
    p_account_id: userId,
    p_room_code: roomCode,
  });
  if (!error) {
    if (data === null) return null;
    if (data?.retry === true) {
      throw new DailyRequestError('Please wait a moment and try joining voice again.', 503);
    }
    if (Number.isSafeInteger(data?.expires_at) &&
        (data.call_seconds === undefined || (Number.isSafeInteger(data.call_seconds) && data.call_seconds > 0)) &&
        (data.claim_id === null || typeof data.claim_id === 'string')) {
      return data;
    }
  }
  throw new DailyRequestError('Could not check the monthly voice allowance.', 503, error);
}

async function _reportedCalls(window, providerRoom, signal) {
  const params = new URLSearchParams({ room: providerRoom, limit: '100' });
  const calls = new Map();
  let oldestEnd;
  do {
    const page = await dailyFetch(`/meetings?${params}`, { signal });
    if (!Array.isArray(page?.data)) throw new DailyRequestError('Could not read voice usage.', 503);
    for (const meeting of page.data) {
      if (!Array.isArray(meeting.participants)) throw new DailyRequestError('Incomplete meeting history.', 503);
      for (const participant of meeting.participants) {
        if (participant.user_id !== window.account_id) continue;
        const start = participant.join_time;
        const duration = participant.duration;
        if (!Number.isFinite(start) || !Number.isFinite(duration)) {
          throw new DailyRequestError('Incomplete participant history.', 503);
        }
        if (start >= window.expires_at || start + duration < window.started_at - 15) continue;
        // Daily can split one uninterrupted participant across consecutive meetings.
        const id = participant.participant_id;
        const previous = calls.get(id);
        const joined = Math.min(previous?.joined_at ?? start, start);
        const end = Math.max(previous ? previous.joined_at + previous.duration : 0, start + duration);
        calls.set(id, { session_id: id, joined_at: joined, duration: end - joined });
      }
    }
    const last = page.data.at(-1);
    if (page.data.length < 100) break;
    if (!last?.id || params.get('starting_after') === last.id) throw new DailyRequestError('Incomplete meeting history.', 503);
    params.set('starting_after', last.id);
    oldestEnd = last.start_time + last.duration;
  } while (oldestEnd >= window.started_at);
  return Array.from(calls.values());
}

async function _reconcileVoiceWindows(userId, includeOthers, signal) {
  const db = getSupabaseClient();
  const { data: windows, error } = await db.rpc('unsettled_voice_windows', {
    p_account_id: userId, p_include_others: includeOthers,
  });
  if (error) throw new DailyRequestError('Could not check voice usage.', 503, error);
  // A token may still be funding a live call after its admission deadline.
  const now = Date.now() / 1000;
  const presence = windows.some(window => window.expires_at + 15 > now)
    ? await dailyFetch('/presence', { signal }) : {};
  if (!presence || typeof presence !== 'object' || Array.isArray(presence)) {
    throw new DailyRequestError('Could not check who is in voice.', 503);
  }
  for (const window of windows) {
    // Before roster-specific rooms, Daily prefixed the six-character game code.
    const providerRoom = window.room_code.length === 6 ? `literati-voice-${window.room_code}` : window.room_code;
    const participant = presence[providerRoom]?.find(person => person.userId === window.account_id);
    if (participant) {
      const joinedAt = Date.parse(participant.joinTime) / 1000;
      if (!Number.isFinite(joinedAt) || !Number.isFinite(participant.duration) || participant.duration < 0) {
        throw new DailyRequestError('Incomplete voice presence.', 503);
      }
      if (joinedAt >= window.started_at && joinedAt < window.expires_at) {
        const { data: activeGrantId, error: joinError } = await db.rpc('record_voice_participation', {
          p_account_id: window.account_id, p_room_code: window.room_code,
          p_session_id: participant.id, p_joined_at: joinedAt, p_duration: null,
          p_observed_seconds: participant.duration,
        });
        if (joinError) throw new DailyRequestError('Could not record the active call.', 503, joinError);
        if (activeGrantId === window.grant_id) continue;
      }
    }
    const calls = await _reportedCalls(window, providerRoom, signal);
    const { error: updateError } = await db.rpc('reconcile_voice_history', {
      p_grant_id: window.grant_id, p_calls: calls,
    });
    if (updateError) throw new DailyRequestError('Could not reconcile voice usage.', 503, updateError);
  }
  return windows.length > 0;
}

async function getVoiceBalance(userId) {
  await _reconcileVoiceWindows(userId, false);
  const { data, error } = await getSupabaseClient().rpc('voice_balance', { p_account_id: userId });
  if (error || !Number.isInteger(data?.remainingSeconds) || !Number.isInteger(data?.totalSeconds)) {
    throw new DailyRequestError('Could not read the voice balance.', 503, error);
  }
  return data;
}

async function _finishVoiceWindow(claimId, issued) {
  const { data, error } = await getSupabaseClient().rpc('finish_voice_window', {
    p_claim_id: claimId,
    p_issued: issued,
  });
  if (error || (issued && data !== true)) {
    throw new DailyRequestError('Could not confirm the voice reservation. Try joining again.', 503, error);
  }
}

/** `byUserId` replaces the whole old one, and Daily ignores a change without it, so it is always complete. */
function _receivePermissions(silencedIds) {
  return { base: true, byUserId: Object.fromEntries(silencedIds.map((playerId) => [playerId, false])) };
}

async function createMeetingToken({ roomName, userId, silencedIds, expiresAtSeconds, callSeconds }, signal) {
  if (expiresAtSeconds <= Math.floor(Date.now() / 1000)) {
    throw new DailyRequestError('The voice window expired. Try joining again.', 503);
  }

  const response = await dailyFetch('/meeting-tokens', {
    method: 'POST',
    signal,
    body: JSON.stringify({
      properties: {
        room_name: roomName,
        user_id: userId,
        user_name: 'Player',
        is_owner: false,
        exp: expiresAtSeconds,
        ...(callSeconds ? { eject_after_elapsed: callSeconds, eject_at_token_exp: false } : { eject_at_token_exp: true }),
        start_audio_off: false,
        start_video_off: true,
        enable_prejoin_ui: false,
        enable_screenshare: false,
        permissions: {
          canSend: ['audio'],
          ...(silencedIds.length > 0 && { canReceive: _receivePermissions(silencedIds) }),
        },
      },
    }),
  });

  if (typeof response?.token !== 'string' || !response.token) {
    throw new DailyRequestError('The voice provider did not return a meeting token.', 502);
  }

  return {
    token: response.token,
    expiresAt: new Date(expiresAtSeconds * 1000).toISOString(),
  };
}

/**
 * `silencedNow` returns the players this one must not hear, or throws when they may not talk. It is asked just before the
 * token, because everything before that can take seconds.
 */
async function joinRoom({ voiceRoomKey, userId, silencedNow }, signal) {
  if (!voiceRoomKey || !userId || !silencedNow) {
    throw new DailyRequestError('voiceRoomKey, userId, and silencedNow are required');
  }

  getConfig();
  signal?.throwIfAborted();
  const room = await ensureRoom(voiceRoomKey);
  signal?.throwIfAborted();
  let reservation = await _reserveVoiceWindow(userId, voiceRoomKey);
  if (reservation === null && await _reconcileVoiceWindows(userId, true, signal)) {
    reservation = await _reserveVoiceWindow(userId, voiceRoomKey);
  }
  if (reservation === null) return null;

  const claimId = reservation.claim_id;
  let meetingToken;
  try {
    signal?.throwIfAborted();
    meetingToken = await createMeetingToken({
      roomName: room.name,
      userId,
      silencedIds: silencedNow(),
      expiresAtSeconds: reservation.expires_at,
      callSeconds: reservation.call_seconds,
    }, signal);
    signal?.throwIfAborted();
  } catch (error) {
    if (claimId) {
      try {
        await _finishVoiceWindow(claimId, false);
      } catch (releaseError) {
        console.error('[voice] Failed to release the pending reservation:', releaseError);
      }
    }
    throw error;
  }

  if (claimId) await _finishVoiceWindow(claimId, true);

  return {
    roomName: room.name,
    roomUrl: room.url,
    meetingToken: meetingToken.token,
    expiresAt: meetingToken.expiresAt,
  };
}

/** Everyone in the call, as [{ id, userId }] with the session's ID. */
async function sessionsIn(voiceRoomKey) {
  const presence = await _roomFetch(voiceRoomKey, '/presence');
  if (!presence) return [];
  if (!Array.isArray(presence.data)) throw new DailyRequestError('Could not check who is in voice.', 503);
  return presence.data;
}

/** Changes whom one session in the call hears. */
async function limitSession(voiceRoomKey, sessionId, silencedIds) {
  // Not _roomFetch, because a 404 is a failure here.
  await dailyFetch(`/rooms/${encodeURIComponent(voiceRoomKey)}/update-permissions`, {
    method: 'POST',
    body: JSON.stringify({ data: { [sessionId]: { canReceive: _receivePermissions(silencedIds) } } }),
  });
}

async function ejectPlayers(voiceRoomKey, playerIds) {
  await _roomFetch(voiceRoomKey, '/eject', { user_ids: playerIds });
}

function _clearRoomCache() {
  roomCache.clear();
}

module.exports = {
  DailyRequestError,
  getVoiceBalance,
  joinRoom,
  sessionsIn,
  limitSession,
  ejectPlayers,
  _clearRoomCache,
};

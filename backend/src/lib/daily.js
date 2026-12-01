'use strict';

const { getSupabaseClient } = require('../db/supabase');

/**
 * Daily REST API helper for Literati voice rooms.
 *
 * Responsibilities:
 *   - Validate Daily env configuration
 *   - Lazily create one private Daily room per Literati room code
 *   - Mint short-lived meeting tokens for authenticated players
 *
 * Room strategy:
 *   literati-voice-<ROOMCODE>
 *
 * The room name is stable so rematches that stay inside the same Literati room
 * code can keep using the same voice room.
 */

const DAILY_API_BASE_URL = 'https://api.daily.co/v1';
const DAILY_REQUEST_TIMEOUT_MS = 5000;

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

function normalizeRoomCode(roomCode) {
  return String(roomCode || '').trim().toUpperCase();
}

function buildDailyRoomName(roomCode) {
  return `literati-voice-${normalizeRoomCode(roomCode)}`;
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
  const signal = AbortSignal.timeout(DAILY_REQUEST_TIMEOUT_MS);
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

async function getRoomByName(roomName) {
  try {
    return await dailyFetch(`/rooms/${encodeURIComponent(roomName)}`, {
      method: 'GET',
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
        enforce_unique_user_ids: true,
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
  if (room.privacy === 'private' && room.config?.enforce_unique_user_ids === true) {
    return toCachedRoom(room);
  }

  const updatedRoom = await dailyFetch(`/rooms/${encodeURIComponent(room.name)}`, {
    method: 'POST',
    body: JSON.stringify({
      privacy: 'private',
      properties: { enforce_unique_user_ids: true },
    }),
  });
  return toCachedRoom(updatedRoom);
}

async function ensureRoom(roomCode) {
  const normalizedRoomCode = normalizeRoomCode(roomCode);
  const cachedRoom = roomCache.get(normalizedRoomCode);
  if (cachedRoom) return cachedRoom;

  const roomName = buildDailyRoomName(normalizedRoomCode);
  const existingRoom = await getRoomByName(roomName);

  if (existingRoom) {
    const cached = await _configureExistingRoom(existingRoom);
    roomCache.set(normalizedRoomCode, cached);
    return cached;
  }

  try {
    const createdRoom = await createRoom(roomName);
    roomCache.set(normalizedRoomCode, createdRoom);
    return createdRoom;
  } catch (error) {
    // Two players can race on first join. If another request created the room
    // after our GET but before our POST, re-fetch and continue.
    if (error.upstreamStatus === 409) {
      const room = await getRoomByName(roomName);
      if (room) {
        const cached = await _configureExistingRoom(room);
        roomCache.set(normalizedRoomCode, cached);
        return cached;
      }
    }
    throw error;
  }
}

async function _reserveVoiceWindow(userId, roomCode) {
  const { data, error } = await getSupabaseClient().rpc('reserve_voice_window', {
    p_account_id: userId,
    p_room_code: roomCode,
  });
  if (!error) {
    if (data === null) return null;
    if (data?.retry === true) {
      throw new DailyRequestError('Please wait a moment and try joining voice again.', 503);
    }
    if (Number.isSafeInteger(data?.expires_at) && (data.claim_id === null || typeof data.claim_id === 'string')) {
      return data;
    }
  }
  throw new DailyRequestError('Could not check the monthly voice allowance.', 503, error);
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

async function createMeetingToken({ roomName, userId, userName, expiresAtSeconds }) {
  if (expiresAtSeconds <= Math.floor(Date.now() / 1000)) {
    throw new DailyRequestError('The voice window expired. Try joining again.', 503);
  }

  const response = await dailyFetch('/meeting-tokens', {
    method: 'POST',
    body: JSON.stringify({
      properties: {
        room_name: roomName,
        user_id: userId,
        user_name: userName,
        is_owner: false,
        exp: expiresAtSeconds,
        eject_at_token_exp: true,
        start_audio_off: true,
        start_video_off: true,
        enable_prejoin_ui: false,
        enable_screenshare: false,
        permissions: { canSend: ['audio'] },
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

async function joinRoom({ roomCode, userId, userName }) {
  if (!roomCode || !userId || !userName) {
    throw new DailyRequestError('roomCode, userId, and userName are required');
  }

  const normalizedRoomCode = normalizeRoomCode(roomCode);
  getConfig();
  const room = await ensureRoom(normalizedRoomCode);
  const reservation = await _reserveVoiceWindow(userId, normalizedRoomCode);
  if (reservation === null) return null;

  const claimId = reservation.claim_id;
  let meetingToken;
  try {
    meetingToken = await createMeetingToken({
      roomName: room.name,
      userId,
      userName,
      expiresAtSeconds: reservation.expires_at,
    });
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

function _clearRoomCache() {
  roomCache.clear();
}

module.exports = {
  DailyRequestError,
  buildDailyRoomName,
  joinRoom,
  _clearRoomCache,
};

'use strict';
const { ownsRewardAvatar, isRewardAvatar } = require('./rewards');
const { DEFAULT_AVATAR_ID, VALID_AVATAR_IDS } = require('../sessions/guestSessionStore');

const { randomUUID } = require('crypto');
const { generateTaunt } = require('../lib/tauntVoice');
const { SafetyUnavailableError, canMakeLines, getPolicy, loadMissingPolicies, loadPolicies } = require('../safety/policy');
const { isLineAllowed } = require('../safety/views');

const BUCKET = 'custom-taunts';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RECORDING_COLUMNS = 'user_id,avatar_id,outcome,slot,text,audio_path';
const PAGE_SIZE = 500;
const MONTHLY_LIMIT = 10;
const MAX_LINE_LENGTH = 30;

function _error(message, statusCode = 503, code) {
  return Object.assign(new Error(message), { statusCode, code });
}

function _calendar() {
  const now = new Date();
  return {
    month: now.toISOString().slice(0, 7),
    resetAt: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString(),
  };
}

function _validAvatar(avatarId) {
  return VALID_AVATAR_IDS.includes(avatarId) || isRewardAvatar(avatarId);
}

function _mutationAllowance(result) {
  const { month, resetAt } = _calendar();
  const rolledOver = result.generation_month && result.generation_month.slice(0, 7) !== month;
  return { remaining: rolledOver ? MONTHLY_LIMIT : result.remaining, resetAt };
}

function _audioUrl(path, supabase) {
  return path ? supabase.storage.from(BUCKET).getPublicUrl(path).data.publicUrl : null;
}

/** The address of the clip with this ID. */
function clipUrl(userId, lineId, supabase) {
  return _audioUrl(`${userId}/${lineId}.wav`, supabase);
}

/** A slot as its owner sees it. A hidden line keeps its text, so that they know which one it was. */
function _slotFor(userId, { outcome, slot, text, avatarId, audioPath }, supabase) {
  const hidden = Boolean(text) && !isLineAllowed({ text, audioUrl: audioPath }, getPolicy(userId));
  return {
    outcome, slot, text: text || '', avatarId: text ? avatarId : null,
    audioUrl: text && !hidden ? _audioUrl(audioPath, supabase) : null, ...(hidden && { hidden }),
  };
}

async function _readRecordings(makeQuery) {
  const rows = [];
  let total;
  do {
    const query = makeQuery(rows.length === 0 ? { count: 'exact' } : {});
    const { data, error, count } = await query.order('slot').order('outcome').order('user_id').order('avatar_id')
      .range(rows.length, rows.length + PAGE_SIZE - 1);
    if (error) throw _error('Could not load your custom taunts. Please try again.');
    if (!data?.length) break;
    total ??= count;
    rows.push(...data);
    if (total == null && data.length < PAGE_SIZE) break;
  } while (total == null || rows.length < total);
  return rows;
}

async function getTauntSlots(userId, supabase, avatarId) {
  const legacy = avatarId === undefined;
  if (legacy) {
    const profile = await supabase.from('user_profiles').select('avatar_id').eq('id', userId).maybeSingle();
    if (profile.error) throw _error('Could not load your equipped avatar. Please try again.');
    avatarId = profile.data?.avatar_id ?? DEFAULT_AVATAR_ID;
  }
  if (!_validAvatar(avatarId)) throw _error('Choose a valid avatar.', 400);
  const [usage, removed, recordings] = await Promise.all([
    supabase.from('user_taunt_monthly_usage').select('generation_month,generation_count').eq('user_id', userId).maybeSingle(),
    supabase.from('removed_lines').select('outcome,slot').eq('user_id', userId).eq('avatar_id', avatarId),
    _readRecordings(options => {
      const query = supabase.from('user_avatar_taunts').select(RECORDING_COLUMNS, options).eq('user_id', userId).eq('avatar_id', avatarId);
      return legacy ? query.in('slot', [0, 1]) : query;
    }),
  ]);
  if (usage.error) throw _error('Could not load your recording allowance. Please try again.');
  if (removed.error) throw _error('Could not load your custom taunts. Please try again.');
  // Last, so that memory still holds the policy when the lines are checked.
  await loadPolicies(supabase, [{ playerId: userId }]);
  const { month, resetAt } = _calendar();
  const used = usage.data?.generation_month?.slice(0, 7) === month ? usage.data.generation_count : 0;
  const remaining = Math.max(0, MONTHLY_LIMIT - used);
  const saved = recordings.map(row => _slotFor(userId, { ...row, avatarId: row.avatar_id, audioPath: row.audio_path }, supabase));
  const notices = removed.data.map(({ outcome, slot }) => ({ outcome, slot, text: '', avatarId, audioUrl: null, hidden: true }));
  // One for each place. A saved line comes last, so it wins.
  const places = new Map([...notices, ...saved].map(line => [`${line.outcome} ${line.slot}`, line]));
  const lines = legacy ? ['given', 'denied'].flatMap(outcome => [0, 1].map(slot =>
    places.get(`${outcome} ${slot}`) ?? _slotFor(userId, { outcome, slot }, supabase),
  )) : [...places.values()].sort((a, b) => a.slot - b.slot);
  return { slots: lines.map(line => ({ ...line, remaining, resetAt })), remaining, resetAt };
}

async function _rpc(supabase, name, params) {
  const { data, error } = await supabase.rpc(name, params);
  if (error) throw _error('Could not save your custom taunt. Please try again.');
  return data;
}

/** Drops the notice for a line that was removed from this place. The text stays refused. */
async function _dismissNotice({ userId, avatarId, outcome, slot }, deletedPath, supabase) {
  const { error } = await supabase.from('removed_lines').update({ avatar_id: null, outcome: null, slot: null })
    .eq('user_id', userId).eq('avatar_id', avatarId).eq('outcome', outcome).eq('slot', slot);
  if (!error) return;
  // Without a deleted line, the notice may be all there was to remove.
  if (!deletedPath) throw _error('Could not save your custom taunt. Please try again.');
  console.error('[taunts] Could not dismiss a notice:', error.code || 'no answer');
}

async function _cleanupOldAudio(userId, supabase) {
  try {
    const bucket = supabase.storage.from(BUCKET);
    const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const { data, error } = await supabase.from('retired_taunt_audio')
      .select('audio_path').eq('user_id', userId).lt('retired_at', cutoff).limit(50);
    if (error || !data?.length) return;
    const candidates = data.map(row => row.audio_path).filter(path => typeof path === 'string' && path.startsWith(`${userId}/`));
    if (!candidates.length) return;
    const active = await supabase.from('user_avatar_taunts').select('audio_path').eq('user_id', userId).in('audio_path', candidates);
    if (active.error || !active.data) return;
    const current = new Set(active.data.map((row) => row.audio_path));
    const expired = candidates.filter(path => !current.has(path));
    if (!expired.length) return;
    const removal = await bucket.remove(expired);
    if (!removal.error) {
      await supabase.from('retired_taunt_audio').delete().eq('user_id', userId).in('audio_path', expired);
    }
  } catch (_err) {
    // Failed cleanup must never undo a published recording.
  }
}

function _validate(input) {
  if (!['given', 'denied'].includes(input.outcome) || !Number.isInteger(input.slot) || input.slot < -1 || input.slot > 2147483647) throw _error('Choose a valid taunt slot.', 400);
  if (typeof input.text !== 'string' || !_validAvatar(input.avatarId)) throw _error('Provide text and a valid avatar.', 400);
  if (/[\p{Cc}]/u.test(input.text)) throw _error('Taunts cannot contain control characters.', 400);
  const text = input.text.trim();
  if (input.slot === -1 && !text) throw _error('Enter a taunt to record.', 400);
  if ([...text].length > MAX_LINE_LENGTH) throw _error('Taunts can use up to 30 characters.', 400);
  return text;
}

/** Why this player may not save this text as a line, or null. */
function lineRefusal(userId, text) {
  const policy = getPolicy(userId);
  if (!canMakeLines(policy)) return _error('Custom lines are off for you.', 403, 'lines_off');
  return isLineAllowed({ text }, policy) ? null : _error("You can't use that line. Try something else.", 422, 'text_refused');
}

function _requireAllowed(userId, text) {
  const refusal = lineRefusal(userId, text);
  if (refusal) throw refusal;
}

async function saveTaunt(input, supabase) {
  const text = _validate(input);
  const { userId, outcome, avatarId } = input;
  // Clearing a line always works.
  if (text) {
    // First, because someone on Home may leave memory during the wait below.
    _requireAllowed(userId, text);
    if (isRewardAvatar(avatarId) && !await ownsRewardAvatar(supabase, userId, avatarId)) throw _error('Avatar locked.', 403);
  }
  const token = randomUUID();
  const params = { p_user_id: userId, p_outcome: outcome, p_slot: input.slot, p_text: text, p_avatar_id: avatarId, p_token: token };
  const begin = await _rpc(supabase, 'begin_taunt_save', params);
  if (begin?.status === 'busy') throw _error('A recording is still being saved. Please try again.', 409);
  if (begin?.status === 'site_quota') throw _error('Literati has reached its shared recording limit. Try again later.', 429, 'site_recording_limit');
  if (begin?.status === 'quota') throw _error('You have used all 10 recordings this month.', 429, 'monthly_recording_limit');
  if (begin?.status === 'missing') throw _error('This taunt no longer exists.', 404);
  const slot = input.slot === -1 ? begin?.slot : input.slot;
  if (begin?.status === 'cleared') await _dismissNotice(input, begin.previous_path, supabase);
  if (begin?.status === 'unchanged' || begin?.status === 'cleared') {
    await _cleanupOldAudio(userId, supabase);
    return { ..._slotFor(userId, { outcome, slot, text, avatarId, audioPath: begin.previous_path }, supabase), ..._mutationAllowance(begin) };
  }
  if (begin?.status !== 'reserved') throw _error('Could not reserve this taunt. Please try again.');
  const path = `${userId}/${token}.wav`;
  async function _recordCost(credits) {
    try {
      await _rpc(supabase, 'settle_taunt_credits', { p_token: token, p_credits: credits });
    } catch {
      // An unconfirmed settlement leaves the original hold in place.
      console.warn('[taunts] Could not settle the reported recording cost.');
    }
  }
  let generationRequested = false;
  let uploadAttempted = false;
  try {
    if (begin.budget_reserved !== true || !Number.isInteger(slot) || slot < 0) throw _error('Recording is temporarily unavailable. Try again later.');
    generationRequested = true;
    const audio = await generateTaunt(text, avatarId, _recordCost);
    uploadAttempted = true;
    const { error } = await supabase.storage.from(BUCKET).upload(path, audio, { contentType: 'audio/wav', cacheControl: '300', upsert: false });
    if (error) throw _error('Could not store the recording. Please try again.', 502);
    // A moderator can have removed this text while it was being recorded.
    if (!await loadMissingPolicies(supabase, [{ playerId: userId }])) throw new SafetyUnavailableError();
    _requireAllowed(userId, text);
    const result = await _rpc(supabase, 'complete_taunt_save', { ...params, p_slot: slot, p_audio_path: path });
    if (result?.status !== 'saved') throw _error('The save expired. Please try again.', 409);
    await _cleanupOldAudio(userId, supabase);
    return { ..._slotFor(userId, { outcome, slot, text, avatarId, audioPath: path }, supabase), ..._mutationAllowance(result) };
  } catch (error) {
    if (begin.budget_reserved && !generationRequested) await _recordCost(0);
    try {
      const cancellation = await supabase.rpc('cancel_taunt_save', { p_user_id: userId, p_outcome: outcome, p_slot: slot, p_token: token });
      // Only cancellation proves completion never published this token's audio.
      if (uploadAttempted && !cancellation.error && cancellation.data === true) {
        await supabase.storage.from(BUCKET).remove([path]);
      }
    } catch (_err) {
      // Preserve audio whenever completion or cancellation remains uncertain.
    }
    if (error.statusCode) throw error;
    throw _error('Could not save the recording. Please try again.', 502);
  }
}

async function loadGameTaunts(seats, supabase) {
  const eligible = seats.filter((seat) => !seat.isGuest && !seat.isBot && UUID.test(seat.playerId) && _validAvatar(seat.avatarId)
    && canMakeLines(getPolicy(seat.playerId)));
  if (!eligible.length) return seats;
  try {
    const signal = AbortSignal.timeout(3000);
    const pairs = eligible.map(seat => `and(user_id.eq.${seat.playerId},avatar_id.eq.${seat.avatarId})`);
    const data = await _readRecordings(options => supabase.from('user_avatar_taunts').select(RECORDING_COLUMNS, options)
      .or(pairs.join(',')).abortSignal(signal));
    if (!await loadMissingPolicies(supabase, eligible.map(({ playerId }) => ({ playerId })))) return seats;
    return seats.map((seat) => {
      if (!eligible.includes(seat)) return seat;
      const customTaunts = { given: [], denied: [] };
      for (const row of data || []) {
        if (row.user_id !== seat.playerId || row.avatar_id !== seat.avatarId || !row.text || !row.audio_path || !customTaunts[row.outcome]) continue;
        const line = { text: row.text, avatarId: row.avatar_id, audioUrl: _audioUrl(row.audio_path, supabase) };
        if (isLineAllowed(line, getPolicy(seat.playerId))) customTaunts[row.outcome].push(line);
      }
      return customTaunts.given.length || customTaunts.denied.length ? { ...seat, customTaunts } : seat;
    });
  } catch (_err) {
    return seats;
  }
}

/** Deletes one clip. False when Storage did not confirm it. A clip that is gone already counts as deleted. */
async function removeClip(audioPath, supabase) {
  try {
    const { error } = await supabase.storage.from(BUCKET).remove([audioPath]);
    if (error) throw error;
    return true;
  } catch (error) {
    console.error('[taunts] Could not delete a removed clip:', error.message);
    return false;
  }
}

module.exports = { MAX_LINE_LENGTH, clipUrl, getTauntSlots, lineRefusal, saveTaunt, loadGameTaunts, removeClip };

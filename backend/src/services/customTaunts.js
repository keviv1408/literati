'use strict';
const { ownsRewardAvatar, isRewardAvatar } = require('./rewards');

const { randomUUID } = require('crypto');
const { generateTaunt } = require('../lib/tauntVoice');

const BUCKET = 'custom-taunts';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COLUMNS = 'user_id,outcome,slot,text,avatar_id,audio_path,generation_month,generation_count';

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

async function _readRows(userId, supabase) {
  const { data, error } = await supabase.from('user_taunts').select(COLUMNS).eq('user_id', userId);
  if (error) throw _error('Could not load your custom taunts. Please try again.');
  return data || [];
}

function _audioUrl(path, supabase) {
  return path ? supabase.storage.from(BUCKET).getPublicUrl(path).data.publicUrl : null;
}

async function getTauntSlots(userId, supabase) {
  const rows = await _readRows(userId, supabase);
  const { month, resetAt } = _calendar();
  return ['given', 'denied'].flatMap((outcome) => [0, 1].map((slot) => {
    const row = rows.find((item) => item.outcome === outcome && item.slot === slot);
    const used = row?.generation_month?.slice(0, 7) === month ? row.generation_count : 0;
    return {
      outcome, slot,
      text: row?.text || '',
      avatarId: row?.avatar_id || null,
      audioUrl: _audioUrl(row?.audio_path, supabase),
      remaining: Math.max(0, 4 - (used || 0)),
      resetAt,
    };
  }));
}

async function _rpc(supabase, name, params) {
  const { data, error } = await supabase.rpc(name, params);
  if (error) throw _error('Could not save your custom taunt. Please try again.');
  return data;
}

async function _cleanupOldAudio(userId, supabase) {
  try {
    const current = new Set((await _readRows(userId, supabase)).map((row) => row.audio_path));
    const bucket = supabase.storage.from(BUCKET);
    const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const { data, error } = await supabase.from('retired_taunt_audio')
      .select('audio_path').eq('user_id', userId).lt('retired_at', cutoff);
    if (error || !data) return;
    const expired = data.map((row) => row.audio_path).filter((path) =>
      typeof path === 'string' && path.startsWith(`${userId}/`) && !current.has(path));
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
  if (!['given', 'denied'].includes(input.outcome) || ![0, 1].includes(input.slot)) throw _error('Choose a valid taunt slot.', 400);
  if (typeof input.text !== 'string' || typeof input.avatarId !== 'string' || !/^avatar-([1-9]|1[0-6])$/.test(input.avatarId || '')) throw _error('Provide text and a valid avatar.', 400);
  if (/[\p{Cc}]/u.test(input.text)) throw _error('Taunts cannot contain control characters.', 400);
  const text = input.text.trim();
  if ([...text].length > 30) throw _error('Taunts can use up to 30 characters.', 400);
  return text;
}

async function saveTaunt(input, supabase) {
  const text = _validate(input);
  const { userId, outcome, slot, avatarId } = input;
  if (isRewardAvatar(avatarId) && !await ownsRewardAvatar(supabase, userId, avatarId)) throw _error('Avatar locked.', 403);
  const token = randomUUID();
  const params = { p_user_id: userId, p_outcome: outcome, p_slot: slot, p_text: text, p_avatar_id: avatarId, p_token: token };
  const begin = await _rpc(supabase, 'begin_taunt_save', params);
  if (begin?.status === 'busy') throw _error('This taunt is already being saved. Please wait.', 409);
  if (begin?.status === 'site_quota') throw _error('Literati has reached its shared recording limit. Try again later.', 429, 'site_recording_limit');
  if (begin?.status === 'quota') throw _error('This slot has used all four recordings this month.', 429);
  if (begin?.status === 'unchanged' || begin?.status === 'cleared') {
    const saved = (await getTauntSlots(userId, supabase)).find((item) => item.outcome === outcome && item.slot === slot);
    await _cleanupOldAudio(userId, supabase);
    return saved;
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
    if (begin.budget_reserved !== true) throw _error('Recording is temporarily unavailable. Try again later.');
    const previous = (await getTauntSlots(userId, supabase)).find((item) => item.outcome === outcome && item.slot === slot);
    const reservedMonth = _calendar().month;
    generationRequested = true;
    const audio = await generateTaunt(text, avatarId, _recordCost);
    const audioUrl = _audioUrl(path, supabase);
    uploadAttempted = true;
    const { error } = await supabase.storage.from(BUCKET).upload(path, audio, { contentType: 'audio/wav', upsert: false });
    if (error) throw _error('Could not store the recording. Please try again.', 502);
    const result = await _rpc(supabase, 'complete_taunt_save', { ...params, p_audio_path: path });
    if (result?.status !== 'saved') throw _error('The save expired. Please try again.', 409);
    const calendar = _calendar();
    const saved = { outcome, slot, text, avatarId, audioUrl, remaining: calendar.month === reservedMonth ? Math.max(0, previous.remaining - 1) : 3, resetAt: calendar.resetAt };
    await _cleanupOldAudio(userId, supabase);
    return saved;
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
  const eligible = seats.filter((seat) => !seat.isGuest && !seat.isBot && UUID.test(seat.playerId));
  if (!eligible.length) return seats;
  try {
    const { data, error } = await supabase.from('user_taunts').select('user_id,outcome,slot,text,avatar_id,audio_path').in('user_id', [...new Set(eligible.map((seat) => seat.playerId))]).order('slot').abortSignal(AbortSignal.timeout(3000));
    if (error) return seats;
    return seats.map((seat) => {
      if (!eligible.includes(seat)) return seat;
      const customTaunts = { given: [], denied: [] };
      for (const row of data || []) {
        if (row.user_id !== seat.playerId || !row.text || !row.audio_path || !/^avatar-([1-9]|1[0-6])$/.test(row.avatar_id) || !customTaunts[row.outcome]) continue;
        customTaunts[row.outcome].push({ text: row.text, avatarId: row.avatar_id, audioUrl: _audioUrl(row.audio_path, supabase) });
      }
      return customTaunts.given.length || customTaunts.denied.length ? { ...seat, customTaunts } : seat;
    });
  } catch (_err) {
    return seats;
  }
}

module.exports = { getTauntSlots, saveTaunt, loadGameTaunts };

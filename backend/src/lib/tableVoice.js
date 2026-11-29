'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { mkdir, readFile, rename, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { MAX_DISPLAY_NAME_LENGTH } = require('../sessions/guestSessionStore');

const cache = path.join(__dirname, '../../.cache/table-voice-amuro-en-v4-pcm24');
const voice = '9wuWjGIR6FYAWDzxx9um';
const sampleRate = 24000;
const pending = new Map();

function _lines(players) {
  const seats = players.filter(({ displayName: name }) => typeof name === 'string' && name.trim()
    && name.length <= MAX_DISPLAY_NAME_LENGTH && /^[\p{L}\p{M}\p{N}\p{Zs}_.’'\-\u200c\u200d]+$/u.test(name));
  const lines = new Set();
  for (const asker of seats) {
    lines.add(asker.displayName);
    for (const target of seats) {
      if (asker.teamId !== target.teamId) lines.add(asker.displayName + ' asks ' + target.displayName);
    }
  }
  return [...lines];
}

function _file(line) {
  return path.join(cache, createHash('sha256').update(line).digest('hex') + '.pcm');
}

async function _read(line) {
  try {
    return await readFile(_file(line));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function _record(lines) {
  const sentences = lines.map(line => line + '.');
  const text = sentences.join(' ');
  const response = await fetch('https://api.elevenlabs.io/v1/text-to-speech/' + voice + '/with-timestamps?output_format=pcm_24000', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'xi-api-key': process.env.ELEVENLABS_API_KEY },
    body: JSON.stringify({ text, model_id: 'eleven_v4_turbo', language_code: 'en' }),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error('ElevenLabs HTTP ' + response.status);
  const { audio_base64, alignment } = await response.json();
  const pcm = Buffer.from(audio_base64, 'base64');
  const chars = alignment?.characters;
  if (!chars || chars.join('') !== text) throw new Error('Missing original speech timing');
  const starts = alignment.character_start_times_seconds;
  const ends = alignment.character_end_times_seconds;
  const duration = pcm.length / (2 * sampleRate);
  let index = 0;
  let previousCut = 0;
  const clips = sentences.map((sentence, i) => {
    index += Array.from(sentence).length;
    const end = ends[index - 1];
    const nextStart = i + 1 < sentences.length ? starts[index + 1] : duration;
    const cut = i + 1 === sentences.length ? pcm.length : Math.round((end + nextStart) * sampleRate / 2) * 2;
    if (!Number.isFinite(end) || !Number.isFinite(nextStart) || !Number.isFinite(cut) ||
        cut <= previousCut || cut > pcm.length) throw new Error('Incomplete speech timing');
    const clip = pcm.subarray(previousCut, cut);
    previousCut = cut;
    index += 1;
    return clip;
  });
  await mkdir(cache, { recursive: true });
  await Promise.all(lines.map(async (line, i) => {
    const file = _file(line);
    const temporary = file + '.' + randomUUID();
    await writeFile(temporary, clips[i]);
    await rename(temporary, file);
  }));
}

async function _prepare(lines) {
  const recordings = await Promise.all(lines.map(_read));
  const missing = lines.filter((_, i) => !recordings[i]);
  if (missing.length) await _record(missing);
}

async function prepareTableVoice(players) {
  if (!process.env.ELEVENLABS_API_KEY) return;
  const lines = _lines(players);
  const jobs = new Set(lines.map(line => pending.get(line)).filter(Boolean));
  const fresh = lines.filter(line => !pending.has(line));
  if (fresh.length) {
    const job = _prepare(fresh).finally(() => fresh.forEach(line => pending.delete(line)));
    fresh.forEach(line => pending.set(line, job));
    jobs.add(job);
  }
  // A voice outage must still let the lobby deal the cards.
  await Promise.allSettled(jobs).then(results => {
    if (results.some(result => result.status === 'rejected')) console.warn('[table-voice] Lobby audio preparation failed');
  });
}

async function readTableVoice(players) {
  const entries = await Promise.all(_lines(players).map(async line => {
    const pcm = await _read(line);
    return [line, pcm?.toString('base64')];
  }));
  return Object.fromEntries(entries.filter(([, audio]) => audio));
}

module.exports = { prepareTableVoice, readTableVoice };

'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { mkdir, readFile, rename, writeFile } = require('node:fs/promises');
const path = require('node:path');
const limit = require('p-limit');
const { MAX_DISPLAY_NAME_LENGTH } = require('../sessions/guestSessionStore');

const cache = path.join(__dirname, '../../.cache/table-voice-amuro-en-v4-mp3-44100-128-pairs');
const voice = '9wuWjGIR6FYAWDzxx9um';
const recordSlot = limit(2);
const pending = new Map();

function _lines(players) {
  const seats = players.filter(({ displayName: name }) => typeof name === 'string' && name.trim()
    && name.length <= MAX_DISPLAY_NAME_LENGTH && /^[\p{L}\p{M}\p{N}\p{Zs}_.’'\-\u200c\u200d]+$/u.test(name));
  const lines = new Set();
  for (const asker of seats) {
    for (const target of seats) {
      if (asker.teamId !== target.teamId) lines.add(asker.displayName + ' asks ' + target.displayName);
    }
  }
  return [...lines];
}

function _file(line) {
  return path.join(cache, createHash('sha256').update(line).digest('hex') + '.mp3');
}

async function _read(line) {
  try {
    return await readFile(_file(line));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function logTableVoice(event, fields) {
  console.info('[table-voice]', JSON.stringify({ at: new Date().toISOString(), event, ...fields }));
}

async function _preparePair(line, roomCode, controller) {
  const signal = controller.signal;
  if (await _read(line)) {
    logTableVoice('cache-hit', { roomCode, text: line });
    return;
  }
  await recordSlot(async () => {
    signal.throwIfAborted();
    const text = line + '.';
    logTableVoice('tts-request', { roomCode, voice, model: 'eleven_v4_turbo', text });
    const response = await fetch('https://api.elevenlabs.io/v1/text-to-speech/' + voice + '?output_format=mp3_44100_128', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'xi-api-key': process.env.ELEVENLABS_API_KEY },
      body: JSON.stringify({ text, model_id: 'eleven_v4_turbo', language_code: 'en' }),
      signal,
    });
    if (!response.ok) {
      const error = new Error('ElevenLabs HTTP ' + response.status);
      if ([401, 402, 403, 429].includes(response.status)) controller.abort(error);
      throw error;
    }
    const mp3 = Buffer.from(await response.arrayBuffer());
    if (!mp3.length) throw new Error('Invalid speech audio');
    await mkdir(cache, { recursive: true });
    const file = _file(line);
    const temporary = file + '.' + randomUUID();
    await writeFile(temporary, mp3);
    await rename(temporary, file);
    logTableVoice('tts-saved', { roomCode, text, bytes: mp3.length });
  });
}

function queueTableVoice(players, roomCode) {
  if (!process.env.ELEVENLABS_API_KEY) return;
  const fresh = _lines(players).filter(line => !pending.has(line));
  if (!fresh.length) return;
  const controller = new AbortController();
  const expired = new Promise(resolve => controller.signal.addEventListener('abort', resolve, { once: true }));
  const timeout = setTimeout(() => controller.abort(new Error('Lobby voice preparation timed out')), 30000);
  const jobs = fresh.map(line => {
    const job = _preparePair(line, roomCode, controller)
      .catch(error => logTableVoice('tts-failed', { roomCode, text: line, reason: error.message }))
      .finally(() => pending.delete(line));
    pending.set(line, Promise.race([job, expired]));
    return job;
  });
  void Promise.all(jobs).finally(() => clearTimeout(timeout));
}

async function readTableVoice(players) {
  const lines = _lines(players);
  // A player joining just after the deal can still receive clips the lobby queued.
  await Promise.all(lines.map(line => pending.get(line)));
  const entries = await Promise.all(lines.map(async line => {
    const mp3 = await _read(line);
    return [line, mp3?.toString('base64')];
  }));
  return Object.fromEntries(entries.filter(([, audio]) => audio));
}

module.exports = { queueTableVoice, readTableVoice, logTableVoice };

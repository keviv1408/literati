'use strict';

const { WaveFile } = require('wavefile');

const VOICES = {
  'avatar-15': 'R8yx8M2U4ZwZK8trfpkc',
  'avatar-16': 'U5UjeJMsOvyhYhXfZdvZ',
  'avatar-14': 'QzTKubutNn9TjrB7Xb2Q',
  'avatar-13': '3Drdg7QWqr45nZmYpXRP',
  'avatar-1': '9wuWjGIR6FYAWDzxx9um',
  'avatar-2': 'N2lVS1w4EtoT3dr4eOWO',
  'avatar-3': 'ZwLTvq6uCfb4W00YFl7F',
  'avatar-4': 'Xb7hH8MSUJpSbSDYk0k2',
  'avatar-5': 'keLVje3aBMuRpxuu0bqO',
  'avatar-6': 'pqHfZKP75CvOlQylNhV4',
  'avatar-7': 'IKne3meq5aSn9XLyUdCD',
  'avatar-8': 'EXAVITQu4vr4xnSDxMaL',
  'avatar-9': '2zRM7PkgwBPiau2jvVXc',
  'avatar-10': 'ocZQ262SsZb9RIxcQBOj',
  'avatar-11': 'SOYHLrjzK2X1ezoPC6cr',
  'avatar-12': 'pFZP5JQG7iQjIQuC4Bku',
};

function _error(message, statusCode, code) {
  return Object.assign(new Error(message), { statusCode, code });
}

async function generateTaunt(text, avatarId, recordCost) {
  const voiceId = VOICES[avatarId];
  if (!voiceId) {
    await recordCost?.(0);
    throw _error('Choose a valid avatar.', 400);
  }
  if (!process.env.ELEVENLABS_API_KEY) {
    await recordCost?.(0);
    throw _error('Custom voice generation is not configured.', 503);
  }
  let pcm;
  try {
    const response = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=pcm_24000`,
      {
        method: 'POST',
        headers: { 'xi-api-key': process.env.ELEVENLABS_API_KEY, 'Content-Type': 'application/json', Accept: 'audio/pcm' },
        body: JSON.stringify({
          text,
          model_id: avatarId === 'avatar-7' || avatarId === 'avatar-10' ? 'eleven_v4' : 'eleven_v4_turbo',
          language_code: 'en',
        }),
        signal: AbortSignal.timeout(30_000),
      },
    );
    const cost = response.headers?.get('character-cost');
    if (recordCost && typeof cost === 'string' && /^\d+(?:\.\d+)?$/.test(cost)) {
      const credits = Math.ceil(Number(cost));
      if (Number.isSafeInteger(credits)) await recordCost(credits);
    }
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      const code = body?.detail?.code ?? body?.detail?.status;
      if (response.status === 402 || code === 'insufficient_credits' || code === 'quota_exceeded') {
        throw _error('Literati is out of recording credits. Try again later.', 503, 'recording_credits_unavailable');
      }
      throw new Error('Provider rejected generation');
    }
    pcm = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    if (error?.code === 'recording_credits_unavailable') throw error;
    throw _error('Voice generation failed. Please try again.', 502);
  }
  if (pcm.length === 0 || pcm.length % 2 !== 0) {
    throw _error('Voice generation returned invalid audio. Please try again.', 502);
  }
  if (pcm.length > 24_000 * 2 * 3) {
    throw _error('The recording is longer than 3 seconds. Shorten your text and try again.', 502, 'audio_too_long');
  }
  const samples = new Int16Array(pcm.length / 2);
  for (let index = 0; index < samples.length; index++) samples[index] = pcm.readInt16LE(index * 2);
  const wav = new WaveFile();
  wav.fromScratch(1, 24_000, '16', samples);
  return Buffer.from(wav.toBuffer());
}

module.exports = { generateTaunt };

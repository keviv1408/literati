'use strict';
const { generateTaunt } = require('../lib/tauntVoice');
const originalFetch = global.fetch;
const originalKey = process.env.ELEVENLABS_API_KEY;
beforeEach(() => {
  process.env.ELEVENLABS_API_KEY = 'test-key';
  global.fetch = jest.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => new ArrayBuffer(48000) });
});
afterEach(() => {
  global.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.ELEVENLABS_API_KEY;
  else process.env.ELEVENLABS_API_KEY = originalKey;
});
it('wraps 24kHz signed 16-bit mono PCM with the shipped voice and no speech tags', async () => {
  const wav = await generateTaunt('Try again!', 'avatar-7');
  expect(wav.subarray(0, 4).toString()).toBe('RIFF');
  expect(wav.readUInt32LE(24)).toBe(24000);
  expect(wav.readUInt16LE(22)).toBe(1);
  expect(wav.readUInt16LE(34)).toBe(16);
  expect(global.fetch.mock.calls[0][0]).toBe('https://api.elevenlabs.io/v1/text-to-speech/IKne3meq5aSn9XLyUdCD?output_format=pcm_24000');
  const options = global.fetch.mock.calls[0][1];
  expect(options.headers['xi-api-key']).toBe('test-key');
  expect(JSON.parse(options.body)).toEqual({ text: 'Try again!', model_id: 'eleven_v4_turbo', language_code: 'en' });
  expect(options.signal).toBeDefined();
});
it.each([0, 1, 144002])('rejects invalid or over-three-second PCM of %i bytes', async (bytes) => {
  global.fetch.mockResolvedValue({ ok: true, arrayBuffer: async () => new ArrayBuffer(bytes) });
  await expect(generateTaunt('Nope', 'avatar-1')).rejects.toMatchObject({ statusCode: 502 });
});
it('accepts exactly three seconds', async () => {
  global.fetch.mockResolvedValue({ ok: true, arrayBuffer: async () => new ArrayBuffer(144000) });
  await expect(generateTaunt('Nope', 'avatar-1')).resolves.toBeInstanceOf(Buffer);
});
it('rejects missing configuration without an external call', async () => {
  delete process.env.ELEVENLABS_API_KEY;
  await expect(generateTaunt('Nope', 'avatar-1')).rejects.toMatchObject({ statusCode: 503 });
  expect(global.fetch).not.toHaveBeenCalled();
});
it('rejects unsupported avatars before spending credits', async () => {
  await expect(generateTaunt('Nope', 'avatar-17')).rejects.toMatchObject({ statusCode: 400 });
  expect(global.fetch).not.toHaveBeenCalled();
});
it.each(['http', 'timeout'])('normalizes %s failure without leaking details', async (failure) => {
  if (failure === 'http') global.fetch.mockResolvedValue({ ok: false, status: 401 });
  else global.fetch.mockRejectedValue(new Error('secret details'));
  await expect(generateTaunt('Nope', 'avatar-1')).rejects.toMatchObject({ statusCode: 502 });
});

it.each([
  ['avatar-1', '9wuWjGIR6FYAWDzxx9um'],
  ['avatar-2', 'N2lVS1w4EtoT3dr4eOWO'],
  ['avatar-3', 'ZwLTvq6uCfb4W00YFl7F'],
  ['avatar-4', 'Xb7hH8MSUJpSbSDYk0k2'],
  ['avatar-5', 'keLVje3aBMuRpxuu0bqO'],
  ['avatar-6', 'pqHfZKP75CvOlQylNhV4'],
  ['avatar-7', 'IKne3meq5aSn9XLyUdCD'],
  ['avatar-8', 'EXAVITQu4vr4xnSDxMaL'],
  ['avatar-9', '2zRM7PkgwBPiau2jvVXc'],
  ['avatar-10', 'ocZQ262SsZb9RIxcQBOj'],
  ['avatar-11', 'SOYHLrjzK2X1ezoPC6cr'],
  ['avatar-12', 'pFZP5JQG7iQjIQuC4Bku'],
  ['avatar-13', '3Drdg7QWqr45nZmYpXRP'],
  ['avatar-14', 'QzTKubutNn9TjrB7Xb2Q'],
  ['avatar-15', 'R8yx8M2U4ZwZK8trfpkc'],
  ['avatar-16', 'U5UjeJMsOvyhYhXfZdvZ'],
])('records a custom taunt for %s with its assigned voice on v4 Turbo', async (avatarId, voiceId) => {
  await generateTaunt('Try again!', avatarId);
  const [url, options] = global.fetch.mock.calls[0];
  expect(url).toContain(`/${voiceId}?`);
  expect(JSON.parse(options.body).model_id).toBe('eleven_v4_turbo');
});

it.each([['4', 4], ['5.5', 6], ['0', 0], ['90', 90]])('reports the provider cost %s even if the audio is too long', async (header, expected) => {
  const recordCost = jest.fn();
  global.fetch.mockResolvedValue(new Response(new ArrayBuffer(144002), { headers: { 'character-cost': header } }));
  await expect(generateTaunt('Hi', 'avatar-1', recordCost)).rejects.toMatchObject({ code: 'audio_too_long' });
  expect(recordCost).toHaveBeenCalledWith(expected);
});

it.each([null, '', '-5', 'invalid', '999999999999999999999'])('keeps the reservation on an unknown provider cost %s', async header => {
  const recordCost = jest.fn();
  global.fetch.mockResolvedValue(new Response(new ArrayBuffer(4800), { headers: header === null ? {} : { 'character-cost': header } }));
  await expect(generateTaunt('Hi', 'avatar-1', recordCost)).resolves.toBeInstanceOf(Buffer);
  expect(recordCost).not.toHaveBeenCalled();
});

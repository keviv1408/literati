/**
 * audio.ts — Browser Audio API utility for Literati game sound cues.
 *
 * Synthesizes sounds using the Web Audio API (no external audio files needed).
 * All functions are safe to call in SSR environments — they are no-ops when
 * `window` or `AudioContext` is unavailable.
 *
 * Mute preference is persisted in localStorage under the key `literati:muted`
 * so it survives page refreshes without needing a server round-trip.
 *
 * ## Sound inventory
 * | Function                 | Event                              |
 * |--------------------------|------------------------------------|
 * | playTurnChime()          | Your turn starts / repeats         |
 * | playDealSound()          | Cards are dealt at game start      |
 * | playAskSuccess()         | Card-request succeeds (got card)   |
 * | playAskFail()            | Card-request fails (no card)       |
 * | playDeclarationSuccess() | Declaration is correct             |
 * | playDeclarationFail()    | Declaration is incorrect           |
 *
 * @example
 * // Play the turn-start chime if the user is not muted:
 * import { playTurnChime } from '@/lib/audio';
 * playTurnChime();
 *
 * @example
 * // Toggle mute and read back the new state:
 * import { toggleMuted, isMuted } from '@/lib/audio';
 * const nowMuted = toggleMuted();
 * console.log(nowMuted); // true | false
 */

// soundManager imports this file too. That is safe because neither uses the other while loading.
import { soundManager } from '@/lib/soundManager';

/** localStorage key used to persist the mute preference. */
export const AUDIO_SETTINGS_CHANGED = 'audio-settings-changed';
export const MUTE_STORAGE_KEY = 'literati:muted';

/** Whether a real user gesture has unlocked Web Audio for this page session. */
let _audioUnlocked = false;
/** Whether the shared AudioContext has been explicitly unlocked for iOS. */
let _sharedAudioPrimed = false;

// ---------------------------------------------------------------------------
// Mute preference helpers
// ---------------------------------------------------------------------------

/**
 * Returns `true` if the user has muted game sounds.
 * Safe to call in SSR (returns `false` when `localStorage` is unavailable).
 */
export function isMuted(): boolean {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') {
    return false;
  }
  return localStorage.getItem(MUTE_STORAGE_KEY) === 'true';
}

/**
 * Persists the given mute preference to localStorage.
 * No-op in SSR environments.
 */
export function setMuted(muted: boolean): void {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') {
    return;
  }
  localStorage.setItem(MUTE_STORAGE_KEY, muted ? 'true' : 'false');
  window.dispatchEvent(new Event(AUDIO_SETTINGS_CHANGED));
}

/**
 * Toggles the mute preference and returns the new state.
 *
 * @returns `true` if sounds are now muted, `false` if unmuted.
 */
export function toggleMuted(): boolean {
  const next = !isMuted();
  setMuted(next);
  return next;
}

export function unlockGameAudio(): void {
  const ctx = _getSharedCtx();
  if (!ctx) return;
  _audioUnlocked = true;
  _ensureContextRunning(ctx);
  if (!_sharedAudioPrimed) {
    _primeSharedAudio(ctx);
    _preloadBuffers();
  }
}

export function watchGameAudio(onBlocked: (blocked: boolean) => void) {
  const ctx = _getSharedCtx();
  if (!ctx) return;

  const listeners = new AbortController();
  const { signal } = listeners;
  const update = () => onBlocked(_isContextBlocked(ctx));
  const recover = () => {
    if (!document.hidden) _ensureContextRunning(ctx);
  };
  ctx.addEventListener('statechange', update, { signal });
  document.addEventListener('visibilitychange', recover, { signal });
  window.addEventListener('focus', recover, { signal });
  window.addEventListener('pageshow', recover, { signal });
  window.addEventListener('pointerup', unlockGameAudio, { capture: true, passive: true, signal });
  window.addEventListener('keydown', unlockGameAudio, { capture: true, signal });
  update();
  recover();
  return () => listeners.abort();
}

function hasUserActivatedAudio(): boolean {
  if (_audioUnlocked) return true;
  if (typeof navigator === 'undefined') return false;

  const nav = navigator as Navigator & {
    userActivation?: { hasBeenActive?: boolean; isActive?: boolean };
  };

  return Boolean(nav.userActivation?.hasBeenActive || nav.userActivation?.isActive);
}

// ---------------------------------------------------------------------------
// Sound synthesis
// ---------------------------------------------------------------------------

/**
 * Resolves the best available AudioContext constructor, or `null` if Web
 * Audio API is unavailable (SSR or unsupported browser).
 */
function getAudioContextConstructor(): (new () => AudioContext) | null {
  if (typeof window === 'undefined') return null;
  // Standard + webkit prefix for older Safari
  return (
    (window as Window & { AudioContext?: new () => AudioContext }).AudioContext ??
    (window as Window & { webkitAudioContext?: new () => AudioContext })
      .webkitAudioContext ??
    null
  );
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Plays a sequence of synthesised tones from the shared AudioContext.
 * Each tone uses a linear-attack / exponential-decay envelope.
 *
 * @param tones  Array of `{ freq, delay, duration, peak }` descriptors.
 *               `delay` is seconds from `ctx.currentTime`.
 *               `duration` is the decay length in seconds (tone audible for ~this long).
 *               `peak` is the maximum gain (0–1, default 0.18).
 */
function _playTones(
  tones: Array<{ freq: number; delay: number; duration: number; peak?: number }>,
): void {
  const ctx = getTableAudioContext();
  if (!ctx) return;

  try {
    const now = ctx.currentTime;

    tones.forEach(({ freq, delay, duration, peak = 0.18 }) => {
      const osc  = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.type = 'sine';
      osc.frequency.value = freq;

      const t = now + delay;
      // Quick linear attack
      gain.gain.setValueAtTime(0, t);
      gain.gain.linearRampToValueAtTime(peak, t + 0.015);
      // Exponential decay to near-zero
      gain.gain.exponentialRampToValueAtTime(0.001, t + duration);

      osc.connect(gain);
      gain.connect(_getEffectsOutput(ctx));

      osc.start(t);
      osc.stop(t + duration + 0.005);
    });
  } catch {
    // Fail silently — audio is always optional.
  }
}

// ---------------------------------------------------------------------------
// File-based audio playback (Web Audio API — mobile-safe)
// ---------------------------------------------------------------------------

const _askSuccessSoundPaths = [
  '/sounds/askSuccess.mp3',
  '/sounds/woohoo.mp3',
  '/sounds/gunshot.mp3',
] as const;

const _askFailSoundPaths = [
  '/sounds/askFail.mp3',
  '/sounds/uhohh.mp3',
  '/sounds/oh-no.mp3',
] as const;

const _declarationSuccessSoundPath = '/sounds/declarationSuccess.mp3';
const _declarationFailSoundPath = '/sounds/declarationFail.mp3';

/** All MP3 sound file paths. */
const _soundPaths = [
  ..._askSuccessSoundPaths,
  ..._askFailSoundPaths,
  _declarationSuccessSoundPath,
  _declarationFailSoundPath,
] as const;

/** Shared AudioContext for all gameplay audio (created lazily). */
let _sharedCtx: AudioContext | null = null;

/** Decoded AudioBuffers keyed by path. */
const _bufferCache = new Map<string, AudioBuffer>();

/** In-flight buffer fetch/decode promises keyed by path. */
const _bufferPromises = new Map<string, Promise<AudioBuffer>>();

/** Get or create the shared AudioContext for gameplay audio. */
function _getSharedCtx(): AudioContext | null {
  if (_sharedCtx) return _sharedCtx;
  const AudioCtx = getAudioContextConstructor();
  if (!AudioCtx) return null;
  try {
    _sharedCtx = new AudioCtx();
    return _sharedCtx;
  } catch {
    return null;
  }
}

/** Shared by every effect, so the game volume also reaches a sound that is already playing. */
let _effectsOutput: GainNode | null = null;

function _getEffectsOutput(ctx: AudioContext): GainNode {
  if (_effectsOutput) return _effectsOutput;
  const output = ctx.createGain();
  const update = () => { output.gain.value = isMuted() ? 0 : soundManager.volume; };
  update();
  window.addEventListener(AUDIO_SETTINGS_CHANGED, update);
  output.connect(ctx.destination);
  _effectsOutput = output;
  return output;
}

export function getTableAudioContext(): AudioContext | null {
  const ctx = _getSharedCtx();
  if (ctx?.state === 'running') return ctx;
  if (ctx && hasUserActivatedAudio()) _ensureContextRunning(ctx);
  return null;
}

function _isContextBlocked(ctx: AudioContext): boolean {
  return ctx.state === 'suspended' || (ctx.state as string) === 'interrupted';
}

function _ensureContextRunning(ctx: AudioContext): void {
  if (_isContextBlocked(ctx)) {
    ctx.resume().catch(() => {});
  }
}

function _primeSharedAudio(ctx: AudioContext): void {
  try {
    const source = ctx.createBufferSource();
    source.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
    source.connect(ctx.destination);
    source.start(ctx.currentTime);
    source.stop(ctx.currentTime + 0.001);

    _sharedAudioPrimed = true;
  } catch {
    // Ignore — the next user gesture can try again.
  }
}

function _loadBuffer(path: string): Promise<AudioBuffer> {
  const cached = _bufferCache.get(path);
  if (cached) return Promise.resolve(cached);

  const inFlight = _bufferPromises.get(path);
  if (inFlight) return inFlight;

  const ctx = _getSharedCtx();
  if (!ctx || typeof fetch !== 'function') {
    return Promise.reject(new Error('Audio buffers unavailable'));
  }

  const promise = fetch(path)
    .then((res) => {
      if (!res.ok) {
        throw new Error(`Failed to load ${path}`);
      }
      return res.arrayBuffer();
    })
    .then((data) => ctx.decodeAudioData(data))
    .then((buffer) => {
      _bufferCache.set(path, buffer);
      _bufferPromises.delete(path);
      return buffer;
    })
    .catch((error) => {
      _bufferPromises.delete(path);
      throw error;
    });

  _bufferPromises.set(path, promise);
  return promise;
}

/**
 * Fetch and decode all MP3 files into AudioBuffers.
 * Called once during unlockGameAudio so buffers are ready before any
 * WebSocket event needs them.
 */
function _preloadBuffers(): void {
  for (const path of _soundPaths) {
    void _loadBuffer(path).catch(() => {
      // Fail silently — audio is always optional.
    });
  }
}

function _playFile(path: string): void {
  if (isMuted()) return;

  try {
    const ctx = getTableAudioContext();
    if (!ctx) return;

    const playBuffer = (buffer: AudioBuffer) => {
      if (ctx.state !== 'running' || isMuted()) return;
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(_getEffectsOutput(ctx));
      source.start(0);
    };

    const cached = _bufferCache.get(path);
    if (cached) {
      playBuffer(cached);
      return;
    }

    void _loadBuffer(path)
      .then(playBuffer)
      .catch(() => {
        // Fail silently — audio is always optional.
      });
  } catch {
    // Fail silently — audio is always optional.
  }
}

export function playRewardSound(cue: 'popup' | 'unwrap', volume: () => number) {
  if (typeof document === 'undefined' || document.hidden || isMuted() || !volume()) return;
  const ctx = _getSharedCtx();
  if (!ctx) return;

  const listeners = new AbortController();
  const { signal } = listeners;
  const gain = ctx.createGain();
  let playing: AudioBufferSourceNode | undefined;

  function _stop() {
    if (signal.aborted) return;
    listeners.abort();
    if (playing) {
      playing.onended = null;
      playing.stop();
      playing.disconnect();
    }
    gain.disconnect();
  }

  function _updateVolume() {
    gain.gain.value = volume();
    if (isMuted() || !gain.gain.value) _stop();
  }

  _updateVolume();
  window.addEventListener(AUDIO_SETTINGS_CHANGED, _updateVolume, { signal });
  document.addEventListener('visibilitychange', _stop, { signal });
  const resume = _isContextBlocked(ctx) && (cue === 'unwrap' || hasUserActivatedAudio())
    ? ctx.resume() : undefined;
  void Promise.all([_loadBuffer('/sounds/reward-' + cue + '.mp3'), resume]).then(([buffer]) => {
    // A blocked popup chime must never catch up on the next click.
    if (signal.aborted || ctx.state !== 'running') return _stop();
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(gain);
    gain.connect(ctx.destination);
    source.onended = _stop;
    source.start();
    playing = source;
  }).catch(_stop);
  return _stop;
}

function _pickRandomSoundPath(paths: readonly string[]): string {
  if (paths.length === 0) return '';
  const index = Math.floor(Math.random() * paths.length);
  return paths[index] ?? paths[0];
}

// ---------------------------------------------------------------------------
// Sound synthesis
// ---------------------------------------------------------------------------

/**
 * Plays a short ascending two-tone chime using the Web Audio API.
 *
 * The chime is synthesised from two sine-wave oscillators tuned to E5 (659 Hz)
 * and G#5 (831 Hz), offset by 120 ms.  Each tone uses a quick linear attack
 * (20 ms) followed by an exponential decay (~350 ms) for a natural bell-like
 * quality.  Total audible duration ≈ 500 ms.
 *
 * Silent no-ops when:
 *  • `isMuted()` returns `true`
 *  • Running in an SSR environment (no `window`)
 *  • `AudioContext` is not available in the browser
 *  • Any error occurs during AudioContext setup (fail-silent)
 */
export function playTurnChime(): void {
  if (isMuted()) return;
  _playTones([
    { freq: 659.25, delay: 0.00, duration: 0.35 },
    { freq: 830.61, delay: 0.12, duration: 0.35 },
  ]);
}

/**
 * Plays a cinematic card-deal sound at game start.
 *
 * Two phases matching the visual animation:
 * 1. Gather/riffle: low rumble build-up with a bright sweep
 * 2. Deal: rapid descending flicks suggesting cards leaving the deck
 *
 * Total audible duration ≈ 1.2 s. Silent no-op when muted/SSR.
 */
export function playDealSound(): void {
  if (isMuted()) return;
  _playTones([
    // Gather rumble — low, building
    { freq: 130.81, delay: 0.00, duration: 0.35, peak: 0.06 },
    { freq: 164.81, delay: 0.15, duration: 0.30, peak: 0.08 },
    // Riffle sweep — ascending bright tone
    { freq: 523.25, delay: 0.40, duration: 0.20, peak: 0.10 },
    { freq: 659.25, delay: 0.50, duration: 0.18, peak: 0.08 },
    // Deal flicks — rapid descending
    { freq: 440.00, delay: 0.70, duration: 0.10, peak: 0.12 },
    { freq: 392.00, delay: 0.78, duration: 0.10, peak: 0.11 },
    { freq: 349.23, delay: 0.86, duration: 0.10, peak: 0.10 },
    { freq: 329.63, delay: 0.94, duration: 0.10, peak: 0.09 },
    { freq: 293.66, delay: 1.02, duration: 0.12, peak: 0.08 },
    { freq: 261.63, delay: 1.10, duration: 0.14, peak: 0.07 },
  ]);
}

/**
 * Plays a randomly selected positive confirmation sound when a card request succeeds.
 * Silent no-op when muted, SSR, or AudioContext unavailable.
 */
export function playAskSuccess(): void {
  _playFile(_pickRandomSoundPath(_askSuccessSoundPaths));
}

/**
 * Plays a randomly selected negative sound when a card request fails
 * (opponent doesn't hold it).
 * Silent no-op when muted, SSR, or AudioContext unavailable.
 */
export function playAskFail(): void {
  _playFile(_pickRandomSoundPath(_askFailSoundPaths));
}

/**
 * Plays a triumphant fanfare when a declaration is correct.
 * Silent no-op when muted, SSR, or AudioContext unavailable.
 */
export function playDeclarationSuccess(): void {
  _playFile(_declarationSuccessSoundPath);
}

/**
 * Plays a somber descending motif when a declaration is incorrect.
 * Silent no-op when muted, SSR, or AudioContext unavailable.
 */
export function playDeclarationFail(): void {
  _playFile(_declarationFailSoundPath);
}

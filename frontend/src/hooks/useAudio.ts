'use client';

/**
 * useAudio — React hook for managing game audio cues, mute preference, and
 * volume control.
 *
 * Exposes the shared `muted` and `volume` settings, which stay the same in
 * every component that uses the hook, a `setVolume` callback that saves the
 * level (0 turns sound off), and stable sound callbacks for every game event.
 *
 * Volume is managed by the `soundManager` service — a persistent AudioContext
 * singleton that supports preloading (to unlock audio on mobile browsers) and
 * a per-session volume level stored in localStorage.
 *
 * All sound callbacks are safe to use in SSR and are no-ops when muted.
 *
 * | Callback                 | When to call                                  |
 * |--------------------------|-----------------------------------------------|
 * | playTurnChime()          | Turn starts / repeats (useTurnIndicator)      |
 * | playCardDeal()           | `game_init` with first hand                   |
 * | playAskSuccess()         | `ask_result` where `success === true`         |
 * | playAskFail()            | `ask_result` where `success === false`        |
 * | playDeclarationFanfare() | Any `declaration_result` (correct or not)     |
 *
 * @example
 * const { muted, volume, setVolume, preload,
 *         playAskSuccess, playAskFail, playDeclarationFanfare } = useAudio();
 *
 * // Unlock audio on the very first user interaction
 * <button onClick={preload}>Start game</button>
 *
 * // React to ask results
 * useEffect(() => {
 *   if (lastAskResult?.success) playAskSuccess();
 *   else if (lastAskResult) playAskFail();
 * }, [lastAskResult]);
 *
 * // Volume slider
 * <input type="range" min={0} max={1} step={0.05}
 *   value={volume} onChange={e => setVolume(Number(e.target.value))} />
 */

import { useCallback, useSyncExternalStore } from 'react';
import {
  AUDIO_SETTINGS_CHANGED,
  isMuted,
  setMuted,
  unlockGameAudio,
  playTurnChime as rawPlayChime,
  playDealSound as rawPlayDealSound,
  playAskSuccess as rawPlayAskSuccess,
  playAskFail as rawPlayAskFail,
  playDeclarationSuccess as rawPlayDeclarationSuccess,
  playDeclarationFail as rawPlayDeclarationFail,
} from '@/lib/audio';
import { soundManager } from '@/lib/soundManager';

export interface UseAudioReturn {
  /** Whether game sounds are currently muted. */
  muted: boolean;
  /** Play the turn-start chime (respects mute preference). */
  playTurnChime: () => void;
  /** Play the card-deal sound when cards are distributed at game start. */
  playDealSound: () => void;
  /** Play a positive confirmation sound when a card request succeeds. */
  playAskSuccess: () => void;
  /** Play a negative sound when a card request fails. */
  playAskFail: () => void;
  /** Play a triumphant fanfare when a declaration is correct. */
  playDeclarationSuccess: () => void;
  /** Play a somber motif when a declaration is incorrect. */
  playDeclarationFail: () => void;

  // --- SoundManager-backed features -----------------------------------------

  /**
   * Current game volume (0.0 = off, 1.0 = full).
   * Persisted to localStorage; survives page refresh.
   */
  volume: number;
  /**
   * Set the volume of every game sound. 0 turns sound off and keeps the last
   * level. Values above 1.0 are clamped.
   */
  setVolume: (level: number) => void;
  /**
   * Preload / unlock the AudioContext.
   * Call once on the first user interaction to ensure audio plays immediately
   * on subsequent events (especially important on iOS Safari).
   */
  preload: () => void;
  /**
   * Play a brief "swoosh" when cards are dealt.
   * Backed by SoundManager (respects volume + mute).
   */
  playCardDeal: () => void;
  /**
   * Play a triumphant fanfare when any half-suit declaration fires.
   * Backed by SoundManager (respects volume + mute).
   */
  playDeclarationFanfare: () => void;
}

function _subscribe(onChange: () => void) {
  window.addEventListener(AUDIO_SETTINGS_CHANGED, onChange);
  return () => window.removeEventListener(AUDIO_SETTINGS_CHANGED, onChange);
}

const _getVolume = () => soundManager.volume;

export function useAudio(): UseAudioReturn {
  // The table and its menu use this hook at the same time, so both read the shared setting.
  const muted = useSyncExternalStore(_subscribe, isMuted, () => false);
  const volume = useSyncExternalStore(_subscribe, _getVolume, _getVolume);

  const playTurnChime          = useCallback(() => rawPlayChime(), []);
  const playDealSound          = useCallback(() => rawPlayDealSound(), []);
  const playAskSuccess         = useCallback(() => rawPlayAskSuccess(), []);
  const playAskFail            = useCallback(() => rawPlayAskFail(), []);
  const playDeclarationSuccess = useCallback(() => rawPlayDeclarationSuccess(), []);
  const playDeclarationFail    = useCallback(() => rawPlayDeclarationFail(), []);

  // SoundManager-backed callbacks (persistent AudioContext, volume-aware).
  const setVolume = useCallback((level: number) => {
    if (level > 0) {
      if (isMuted()) unlockGameAudio();
      soundManager.setVolume(level);
    }
    setMuted(level <= 0);
  }, []);

  const preload = useCallback(() => {
    unlockGameAudio();
    soundManager.preload();
  }, []);

  const playCardDeal = useCallback(() => {
    soundManager.playCardDeal();
  }, []);

  const playDeclarationFanfare = useCallback(() => {
    soundManager.playDeclarationFanfare();
  }, []);

  return {
    muted,
    playTurnChime,
    playDealSound,
    playAskSuccess,
    playAskFail,
    playDeclarationSuccess,
    playDeclarationFail,
    volume: muted ? 0 : volume,
    setVolume,
    preload,
    playCardDeal,
    playDeclarationFanfare,
  };
}

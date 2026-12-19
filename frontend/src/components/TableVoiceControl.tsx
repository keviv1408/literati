'use client';

import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import AskSpeechBubbleOverlay, { type AskSpeechBubbleState } from '@/components/AskSpeechBubbleOverlay';
import type { AskResultPayload, GamePlayer } from '@/types/game';
import { getReplyReadMs } from '@/hooks/useReactionBubble';
import { useLanguage } from '@/hooks/useLanguage';
import { AUDIO_SETTINGS_CHANGED, getTableAudioContext } from '@/lib/audio';
import { soundManager } from '@/lib/soundManager';
import { hasTableVoice, tableSpeechClip, tableVoiceUrl } from '@/lib/tableVoice';

type Props = {
  bubble: AskSpeechBubbleState | null;
  muted: boolean;
  botDelayMs?: number;
  isBatch?: boolean;
  roomCode: string;
  players: readonly GamePlayer[];
  move: AskResultPayload | null;
  latestAskId?: string;
  currentTurnId?: string | null;
  declarationActive: boolean;
  getDisplayName: (playerId: string) => string | undefined;
  onReply?: (success: boolean) => void;
};

function _trace(event: string, details: object) {
  console.debug('[table-voice]', JSON.stringify({ at: new Date().toISOString(), event, ...details }));
}

export default function TableVoiceControl({ bubble, muted, botDelayMs, isBatch = false, roomCode, players, move, latestAskId, currentTurnId, declarationActive, getDisplayName, onReply }: Props) {
  const language = useLanguage();
  const buffers = useRef(new Map<string, Promise<AudioBuffer>>());
  const sources = useRef(new Map<AudioBufferSourceNode, GainNode>());
  const playback = useRef<AbortController | null>(null);
  const clearCaptionTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const queue = useRef(Promise.resolve());
  const active = !muted && hasTableVoice(language);
  const asker = players.find(player => player.playerId === move?.askerId);
  const clip = active && !isBatch && bubble ? tableSpeechClip(bubble, language, asker) : undefined;
  const url = active && clip ? (/^https?:\/\//.test(clip) ? clip : tableVoiceUrl(language, clip)) : undefined;
  const phase = bubble?.variant;
  const eventId = move?.voiceEventId;
  // A finished card animation can leave the same voice line playing into the quiet part of a turn.
  const moveKey = eventId ?? latestAskId ?? move;
  const [spoken, setSpoken] = useState<{ bubble: AskSpeechBubbleState; moveKey: typeof moveKey } | null>(null);
  const readCue = useEffectEvent(() => ({ caption: bubble, replyReadMs: getReplyReadMs(botDelayMs) }));
  const readMove = useEffectEvent(() => ({
    roomCode, voiceEventId: move?.voiceEventId, serverTime: move?.serverTime, cardId: move?.cardId,
    askerId: move?.askerId, asker: move && getDisplayName(move.askerId),
    targetId: move?.targetId, target: move && getDisplayName(move.targetId),
  }));
  const readTable = useEffectEvent(() => ({ latestAskId, currentTurnId, visiblePhase: phase }));
  const playReplyCue = useEffectEvent((success: boolean) => onReply?.(success));

  const load = useCallback((url: string, audio: AudioContext) => {
    const cached = buffers.current.get(url);
    if (cached) return cached;
    const result = (async () => {
      const response = await fetch(url);
      if (!response.ok) throw new Error('Recording unavailable');
      return audio.decodeAudioData(await response.arrayBuffer());
    })().catch(cause => { buffers.current.delete(url); throw cause; });
    buffers.current.set(url, result);
    return result;
  }, []);

  useEffect(() => {
    playback.current = document.hidden ? null : new AbortController();
    const playing = sources.current;
    const stop = () => {
      playback.current?.abort();
      playback.current = null;
      clearTimeout(clearCaptionTimer.current);
      setSpoken(null);
      for (const node of playing.keys()) node.stop();
      queue.current = Promise.resolve();
    };
    const updateVolume = () => {
      for (const gain of playing.values()) gain.gain.value = soundManager.volume;
    };
    window.addEventListener(AUDIO_SETTINGS_CHANGED, updateVolume);
    const onVisibilityChange = () => {
      if (document.hidden) stop();
      else playback.current ??= new AbortController();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener(AUDIO_SETTINGS_CHANGED, updateVolume);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      stop();
    };
  }, [active, language, isBatch, roomCode, latestAskId, declarationActive, moveKey]);

  useEffect(() => {
    const signal = playback.current?.signal;
    if (!signal || !active || !phase || soundManager.volume === 0) return;
    const origin = readMove();
    if (declarationActive || (latestAskId && eventId !== latestAskId)) {
      _trace('skipped', { ...origin, phase, reason: 'superseded', ...readTable() });
      return;
    }
    const { caption, replyReadMs } = readCue();
    if (!caption) return;
    const line = { bubble: caption, moveKey };
    // A reply with nothing to play must not wait behind the question, which can outlast its reading time.
    const showSilentReply = (withCue: boolean) => {
      if (signal.aborted || (phase !== 'given' && phase !== 'denied')) return;
      if (withCue) playReplyCue(phase === 'given');
      setSpoken(line);
      clearTimeout(clearCaptionTimer.current);
      clearCaptionTimer.current = setTimeout(() => setSpoken(current => current === line ? null : current), replyReadMs);
    };
    if (!url) {
      _trace('silent', { ...origin, phase, reason: isBatch ? 'multi-card' : 'no-recording' });
      if (!isBatch) showSilentReply(true);
      return;
    }
    const audio = getTableAudioContext();
    if (!audio) {
      _trace('silent', { ...origin, phase, reason: 'audio-locked' });
      // Sound effects share the locked context, so only the caption can help here.
      showSilentReply(false);
      return;
    }
    const queued = performance.now();
    _trace('queued', { ...origin, phase, clip });
    const onFailure = (cause: Error) => {
      if (!signal.aborted) _trace('playback-failed', { ...origin, phase, reason: cause.message });
      showSilentReply(true);
    };
    // Decode the reply while the question plays so the handoff needs no extra network wait.
    void load(url, audio).then(buffer => {
      if (signal.aborted || (phase === 'ask' && readTable().visiblePhase !== 'ask')) return;
      queue.current = queue.current.then(async () => {
        if (signal.aborted) return;
        const gain = audio.createGain();
        gain.gain.value = soundManager.volume;
        gain.connect(audio.destination);
        const node = audio.createBufferSource();
        node.buffer = buffer;
        node.connect(gain);
        sources.current.set(node, gain);
        const readUntil = performance.now() + (phase === 'ask' ? 0 : replyReadMs);
        try {
          await new Promise<void>(resolve => {
            node.onended = () => {
              _trace('ended', { ...origin, phase, clip, interrupted: signal.aborted, ...readTable() });
              resolve();
            };
            _trace('scheduled', { ...origin, phase, clip, ...readTable(), queueMs: Math.round(performance.now() - queued),
              durationMs: Math.round(buffer.duration * 1000) });
            setSpoken(line);
            node.start(audio.currentTime + 0.02);
          });
        } finally {
          if (!signal.aborted) {
            const clear = () => setSpoken(current => current === line ? null : current);
            const remaining = readUntil - performance.now();
            if (remaining > 0) clearCaptionTimer.current = setTimeout(clear, remaining);
            else clear();
          }
          sources.current.delete(node);
          node.disconnect();
          gain.disconnect();
        }
      }).catch(onFailure);
    }).catch(onFailure);
  }, [active, clip, url, phase, load, eventId, isBatch, latestAskId, declarationActive, moveKey, roomCode, language]);

  const visible = active && !isBatch && !declarationActive && spoken && spoken.moveKey === moveKey
    ? spoken.bubble : bubble;
  return visible ? <AskSpeechBubbleOverlay bubble={visible} players={players} /> : null;
}

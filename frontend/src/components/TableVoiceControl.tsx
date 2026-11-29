'use client';

import { useCallback, useEffect, useEffectEvent, useRef } from 'react';
import type { AskSpeechBubbleState } from '@/components/AskSpeechBubbleOverlay';
import type { AskResultPayload, GamePlayer } from '@/types/game';
import { englishAskReply } from '@/hooks/useReactionBubble';
import { useLanguage } from '@/hooks/useLanguage';
import { getTableAudioContext, unlockGameAudio } from '@/lib/audio';
import { soundManager } from '@/lib/soundManager';
import { tableSpeechClip } from '@/lib/tableSpeech';

type Props = {
  bubble: AskSpeechBubbleState | null;
  muted: boolean;
  isBatch?: boolean;
  roomCode: string;
  players: readonly GamePlayer[];
  move: AskResultPayload | null;
  latestAskId?: string;
  currentTurnId?: string | null;
  declarationActive: boolean;
  getDisplayName: (playerId: string) => string | undefined;
};

function _trace(event: string, details: object) {
  console.debug('[table-voice]', JSON.stringify({ at: new Date().toISOString(), event, ...details }));
}

export default function TableVoiceControl({ bubble, muted, isBatch = false, roomCode, players, move, latestAskId, currentTurnId, declarationActive, getDisplayName }: Props) {
  const language = useLanguage();
  const buffers = useRef(new Map<string, Promise<AudioBuffer>>());
  const sources = useRef(new Set<AudioBufferSourceNode>());
  const playback = useRef<AbortController | null>(null);
  const queue = useRef(Promise.resolve());
  const active = !muted && language === 'en';
  const asker = players.find(player => player.playerId === move?.askerId);
  const clip = active && !isBatch && bubble ? tableSpeechClip(bubble, language, asker) : undefined;
  const phase = bubble?.variant;
  const eventId = move?.voiceEventId;
  const readMove = useEffectEvent(() => ({
    roomCode, voiceEventId: move?.voiceEventId, serverTime: move?.serverTime, cardId: move?.cardId,
    askerId: move?.askerId, asker: move && getDisplayName(move.askerId),
    targetId: move?.targetId, target: move && getDisplayName(move.targetId),
  }));
  const upcomingReply = useEffectEvent(() => move && englishAskReply(move, players).replyClip);
  const readTable = useEffectEvent(() => ({ latestAskId, currentTurnId, visiblePhase: phase }));

  useEffect(() => {
    if (!active) return;
    window.addEventListener('pointerup', unlockGameAudio, { once: true });
    window.addEventListener('keydown', unlockGameAudio, { once: true });
    return () => {
      window.removeEventListener('pointerup', unlockGameAudio);
      window.removeEventListener('keydown', unlockGameAudio);
    };
  }, [active]);

  const load = useCallback((clip: string, audio: AudioContext) => {
    const cached = buffers.current.get(clip);
    if (cached) return cached;
    const result = (async () => {
      const response = await fetch('/sounds/table/en/' + clip + '.wav');
      if (!response.ok) throw new Error('Recording unavailable');
      return audio.decodeAudioData(await response.arrayBuffer());
    })().catch(cause => { buffers.current.delete(clip); throw cause; });
    buffers.current.set(clip, result);
    return result;
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    playback.current = controller;
    const playing = sources.current;
    return () => {
      controller.abort();
      for (const node of playing) node.stop();
      queue.current = Promise.resolve();
    };
  }, [active, isBatch, roomCode, latestAskId, declarationActive]);

  useEffect(() => {
    if (!active || !phase || soundManager.volume === 0) return;
    const origin = readMove();
    if (declarationActive || (latestAskId && eventId !== latestAskId)) {
      _trace('skipped', { ...origin, phase, reason: 'superseded', ...readTable() });
      return;
    }
    if (!clip) {
      _trace('silent', { ...origin, phase, reason: isBatch ? 'multi-card' : 'no-recording' });
      return;
    }
    const audio = getTableAudioContext();
    if (!audio) {
      _trace('silent', { ...origin, phase, reason: 'audio-locked' });
      return;
    }
    const signal = playback.current?.signal;
    if (!signal) return;
    const queued = performance.now();
    _trace('queued', { ...origin, phase, clip });
    const reply = phase === 'ask' ? upcomingReply() : undefined;
    queue.current = queue.current.then(async () => {
      if (signal.aborted) return;
      const recording = load(clip, audio);
      // Fetch the answer during the question so a cold download doesn't eat into its speaking time.
      if (reply) void load(reply, audio).catch(() => undefined);
      const buffer = await recording;
      if (signal.aborted) return;
      const gain = audio.createGain();
      gain.gain.value = soundManager.volume;
      gain.connect(audio.destination);
      const node = audio.createBufferSource();
      node.buffer = buffer;
      node.connect(gain);
      sources.current.add(node);
      try {
        await new Promise<void>(resolve => {
          node.onended = () => {
            _trace('ended', { ...origin, phase, clip, interrupted: signal.aborted, ...readTable() });
            resolve();
          };
          _trace('scheduled', { ...origin, phase, clip, ...readTable(), queueMs: Math.round(performance.now() - queued),
            durationMs: Math.round(buffer.duration * 1000) });
          node.start(audio.currentTime + 0.02);
        });
      } finally {
        sources.current.delete(node);
        node.disconnect();
        gain.disconnect();
      }
    }).catch((cause: Error) => { if (!signal.aborted) _trace('playback-failed', { ...origin, phase, reason: cause.message }); });
  }, [active, clip, phase, load, eventId, isBatch, latestAskId, declarationActive]);

  return null;
}

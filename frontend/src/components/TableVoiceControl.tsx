'use client';

import { useCallback, useEffect, useEffectEvent, useRef } from 'react';
import type { AskSpeechBubbleState } from '@/components/AskSpeechBubbleOverlay';
import type { AskResultPayload, GamePlayer } from '@/types/game';
import { useLanguage } from '@/hooks/useLanguage';
import { getTableAudioContext, unlockGameAudio } from '@/lib/audio';
import { HTTP_API_URL } from '@/lib/api';
import { soundManager } from '@/lib/soundManager';
import { tableSpeechParts, type TableClip } from '@/lib/tableSpeech';

type Props = {
  bubble: AskSpeechBubbleState | null;
  muted: boolean;
  isBatch?: boolean;
  roomCode: string;
  bearerToken: string | null;
  spectatorToken?: string | null;
  rosterKey: string;
  players: readonly GamePlayer[];
  move: AskResultPayload | null;
  latestAskId?: string;
  currentTurnId?: string | null;
  declarationActive: boolean;
  getDisplayName: (playerId: string) => string | undefined;
};

function _clipLabel(clip: TableClip) {
  if (typeof clip === 'string') return clip;
  return clip.asker + ' asks ' + clip.target;
}

function _trace(event: string, details: object) {
  console.debug('[table-voice]', JSON.stringify({ at: new Date().toISOString(), event, ...details }));
}

type VoicePack = Record<string, string>;
let lastPack: { key: string; result: Promise<VoicePack> } | null = null;

async function _fetchRecordings(roomCode: string, authorization: string): Promise<VoicePack> {
  const response = await fetch(HTTP_API_URL + '/api/rooms/' + encodeURIComponent(roomCode) + '/table-voice/mp3', {
    headers: { Authorization: authorization },
  });
  if (!response.ok) throw new Error('Room audio HTTP ' + response.status);
  return response.json();
}

function _loadRoomPack(roomCode: string, authorization: string, rosterKey: string) {
  const key = JSON.stringify([roomCode, authorization, rosterKey]);
  if (lastPack?.key === key) return lastPack.result;
  const result = _fetchRecordings(roomCode, authorization).catch((error: Error) => {
    if (lastPack?.result === result) lastPack = null;
    _trace('pack-unavailable', { roomCode, reason: error.message });
    return {};
  });
  lastPack = { key, result };
  return result;
}

export default function TableVoiceControl({ bubble, muted, isBatch = false, roomCode, bearerToken, spectatorToken, rosterKey, players, move, latestAskId, currentTurnId, declarationActive, getDisplayName }: Props) {
  const language = useLanguage();
  const authorization = spectatorToken ? 'Spectator ' + spectatorToken : bearerToken ? 'Bearer ' + bearerToken : null;
  const pack = useRef<VoicePack | null>(null);
  const buffers = useRef(new Map<string, Promise<AudioBuffer>>());
  const sources = useRef(new Set<AudioBufferSourceNode>());
  const playback = useRef<AbortController | null>(null);
  const queue = useRef(Promise.resolve());
  const active = !muted && language === 'en';
  const asker = players.find(player => player.playerId === move?.askerId);
  const parts = JSON.stringify(active && !isBatch && bubble ? tableSpeechParts(bubble, language, asker) : []);
  const phase = bubble?.variant;
  const eventId = move?.voiceEventId;
  const readMove = useEffectEvent(() => ({
    roomCode, voiceEventId: move?.voiceEventId, serverTime: move?.serverTime, cardId: move?.cardId,
    askerId: move?.askerId, asker: move && getDisplayName(move.askerId),
    targetId: move?.targetId, target: move && getDisplayName(move.targetId),
  }));
  const readTable = useEffectEvent(() => ({ latestAskId, currentTurnId, visiblePhase: phase }));

  useEffect(() => {
    if (language !== 'en' || !roomCode || !authorization || rosterKey === '[]') return;
    let current = true;
    const clips = buffers.current;
    void _loadRoomPack(roomCode, authorization, rosterKey).then(recordings => {
      if (current) pack.current = recordings;
    });
    return () => { current = false; pack.current = null; clips.clear(); };
  }, [language, roomCode, authorization, rosterKey]);

  useEffect(() => {
    if (!active) return;
    window.addEventListener('pointerup', unlockGameAudio, { once: true });
    window.addEventListener('keydown', unlockGameAudio, { once: true });
    return () => {
      window.removeEventListener('pointerup', unlockGameAudio);
      window.removeEventListener('keydown', unlockGameAudio);
    };
  }, [active]);

  const load = useCallback((clip: TableClip, audio: AudioContext) => {
    const id = JSON.stringify(clip);
    const cached = buffers.current.get(id);
    if (cached) return cached;
    const result = (async () => {
      if (typeof clip !== 'string') {
        const line = _clipLabel(clip);
        const recordings = pack.current;
        const encoded = recordings && Object.hasOwn(recordings, line) && recordings[line];
        if (!encoded) throw new Error('Player intro unavailable');
        const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
        return audio.decodeAudioData(bytes.buffer);
      }
      const response = await fetch('/sounds/table/en/' + clip + '.wav');
      if (!response.ok) throw new Error('Recording unavailable');
      return audio.decodeAudioData(await response.arrayBuffer());
    })().catch(cause => { buffers.current.delete(id); throw cause; });
    buffers.current.set(id, result);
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
  }, [active, isBatch, roomCode, authorization, rosterKey, latestAskId, declarationActive]);

  useEffect(() => {
    const plan = JSON.parse(parts) as TableClip[];
    if (!active || !phase || soundManager.volume === 0) return;
    const origin = readMove();
    if (declarationActive || (latestAskId && eventId !== latestAskId)) {
      _trace('skipped', { ...origin, phase, reason: 'superseded', ...readTable() });
      return;
    }
    if (!plan.length) {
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
    _trace('queued', { ...origin, phase, clips: plan.map(_clipLabel) });
    queue.current = queue.current.then(async () => {
      if (signal.aborted) return;
      let clips: AudioBuffer[];
      let labels = plan.map(_clipLabel);
      try {
        clips = await Promise.all(plan.map(clip => load(clip, audio)));
      } catch (cause) {
        if (signal.aborted) return;
        if (phase !== 'ask' || plan.length < 2) throw cause;
        // Keep the complete question audible when a guest name can't be synthesized.
        const fallback = plan[plan.length - 1];
        labels = [_clipLabel(fallback)];
        _trace('fallback', { ...origin, phase, reason: String(cause), clips: labels });
        clips = [await load(fallback, audio)];
      }
      if (signal.aborted) return;
      const gain = audio.createGain();
      gain.gain.value = soundManager.volume;
      gain.connect(audio.destination);
      let start = audio.currentTime + 0.02;
      try {
        await Promise.all(clips.map((clip, index) => new Promise<void>(resolve => {
          const node = audio.createBufferSource();
          node.buffer = clip;
          node.connect(gain);
          sources.current.add(node);
          const clipLabel = labels[index];
          node.onended = () => {
            _trace('ended', { ...origin, phase, clip: clipLabel, interrupted: signal.aborted, ...readTable() });
            sources.current.delete(node); node.disconnect(); resolve();
          };
          _trace('scheduled', {
            ...origin, phase, clip: clipLabel, ...readTable(), queueMs: Math.round(performance.now() - queued),
            startsInMs: Math.round((start - audio.currentTime) * 1000), durationMs: Math.round(clip.duration * 1000),
          });
          node.start(start);
          start += clip.duration;
        })));
      } finally {
        gain.disconnect();
      }
    }).catch((cause: Error) => { if (!signal.aborted) _trace('playback-failed', { ...origin, phase, reason: cause.message }); });
  }, [active, parts, phase, load, eventId, isBatch, latestAskId, declarationActive]);

  return null;
}

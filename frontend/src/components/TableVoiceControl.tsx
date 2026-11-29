'use client';

import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import type { AskSpeechBubbleState } from '@/components/AskSpeechBubbleOverlay';
import type { AskResultPayload } from '@/types/game';
import { useLanguage } from '@/hooks/useLanguage';
import { getTableAudioContext, unlockGameAudio } from '@/lib/audio';
import { HTTP_API_URL } from '@/lib/api';
import { t } from '@/lib/i18n';
import { soundManager } from '@/lib/soundManager';
import { tableSpeechParts, type TableClip } from '@/lib/tableSpeech';

type Props = {
  bubble: AskSpeechBubbleState | null;
  muted: boolean;
  isBatch?: boolean;
  roomCode: string;
  bearerToken: string | null;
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

async function _loadRoomPack(roomCode: string, token: string, signal: AbortSignal): Promise<Record<string, string>> {
  const response = await fetch(HTTP_API_URL + '/api/rooms/' + encodeURIComponent(roomCode) + '/table-voice', {
    headers: { Authorization: 'Bearer ' + token }, signal,
  });
  return response.ok ? response.json() : {};
}

export default function TableVoiceControl({ bubble, muted, isBatch = false, roomCode, bearerToken, move, latestAskId, currentTurnId, declarationActive, getDisplayName }: Props) {
  const language = useLanguage();
  const [error, setError] = useState('');
  const pack = useRef<Promise<Record<string, string>> | null>(null);
  const buffers = useRef(new Map<string, Promise<AudioBuffer>>());
  const sources = useRef(new Set<AudioBufferSourceNode>());
  const playback = useRef<AbortController | null>(null);
  const queue = useRef(Promise.resolve());
  const active = !muted && language === 'en';
  const parts = JSON.stringify(active && !isBatch && bubble ? tableSpeechParts(bubble, language) : []);
  const phase = bubble?.variant;
  const eventId = move?.voiceEventId;
  const readMove = useEffectEvent(() => ({
    roomCode, voiceEventId: move?.voiceEventId, serverTime: move?.serverTime, cardId: move?.cardId,
    askerId: move?.askerId, asker: move && getDisplayName(move.askerId),
    targetId: move?.targetId, target: move && getDisplayName(move.targetId),
  }));
  const readTable = useEffectEvent(() => ({ latestAskId, currentTurnId, visiblePhase: phase }));

  useEffect(() => {
    if (!active || !roomCode || !bearerToken) return;
    const controller = new AbortController();
    const clips = buffers.current;
    pack.current = _loadRoomPack(roomCode, bearerToken, controller.signal).catch(() => ({}));
    return () => { controller.abort(); pack.current = null; clips.clear(); };
  }, [active, roomCode, bearerToken]);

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
        const recordings = await pack.current;
        const encoded = recordings && Object.prototype.hasOwnProperty.call(recordings, line) && recordings[line];
        if (!encoded) throw new Error('Player name unavailable');
        const bytes = atob(encoded);
        const buffer = audio.createBuffer(1, bytes.length / 2, 24000);
        const channel = buffer.getChannelData(0);
        for (let i = 0; i < channel.length; i++) {
          const sample = bytes.charCodeAt(2 * i) | (bytes.charCodeAt(2 * i + 1) << 8);
          channel[i] = (sample >= 32768 ? sample - 65536 : sample) / 32768;
        }
        return buffer;
      }
      const response = await fetch('/sounds/table/en/amuro/' + clip + '.wav');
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
  }, [active, isBatch, roomCode, bearerToken, latestAskId, declarationActive]);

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
        setError('');
      } catch (cause) {
        if (signal.aborted) return;
        if (!(cause instanceof Error) || cause.message !== 'Player name unavailable') throw cause;
        setError(cause.message);
        // Keep the complete question audible when a guest name can't be synthesized.
        const fallback = plan[plan.length - 1];
        labels = [_clipLabel(fallback)];
        _trace('fallback', { ...origin, phase, reason: cause.message, clips: labels });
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
    }).catch((cause: Error) => { if (!signal.aborted) setError(cause.message); });
  }, [active, parts, phase, load, eventId, isBatch, latestAskId, declarationActive]);

  return active && error ? <span role="status">{t('tableVoice.error', { reason: error })}</span> : null;
}

'use client';

import { useLocalizedMessage } from '@/hooks/useLocalizedMessage';
import { t } from '@/lib/i18n';
import { playerError } from '@/lib/playerError';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DailyCall,
  DailyParticipant,
  DailyParticipantsObject,
} from '@daily-co/daily-js';
import { joinRoomVoice } from '@/lib/api';

export interface VoiceParticipantState {
  playerId: string;
  sessionId: string;
  displayName: string;
  local: boolean;
  connected: boolean;
  muted: boolean;
  audioTrack: MediaStreamTrack | null;
}

export interface VoiceSeatState {
  connected: boolean;
  muted: boolean;
  speaking: boolean;
  local: boolean;
}

interface UseDailyVoiceOptions {
  roomCode: string | null;
  bearerToken: string | null;
  isGuest: boolean;
  canJoin: boolean;
}

export interface UseDailyVoiceReturn {
  joinVoice: () => Promise<void>;
  leaveVoice: () => Promise<void>;
  toggleMic: () => void;
  clearError: () => void;
  isJoined: boolean;
  isJoining: boolean;
  isLeaving: boolean;
  isMicOn: boolean;
  canJoin: boolean;
  participantCount: number;
  participants: Record<string, VoiceParticipantState>;
  remoteAudioParticipants: VoiceParticipantState[];
  activeSpeakerId: string | null;
  error: string | null;
  getSeatState: (playerId: string | null | undefined) => VoiceSeatState | null;
}

function _getPlayerId(participant: DailyParticipant): string {
  return String(participant.user_id || participant.session_id || '').trim();
}

function _getAudioTrack(participant: DailyParticipant): MediaStreamTrack | null {
  return (
    participant.tracks?.audio?.persistentTrack ||
    participant.tracks?.audio?.track ||
    participant.audioTrack ||
    null
  );
}

function _isParticipantMuted(participant: DailyParticipant): boolean {
  const state = participant.tracks?.audio?.state;
  return state !== 'playable' && !(participant.local && state === 'sendable');
}

function _normalizeParticipants(
  participantsObject: DailyParticipantsObject | undefined | null
): Record<string, VoiceParticipantState> {
  const next: Record<string, VoiceParticipantState> = {};

  if (!participantsObject) return next;

  for (const participant of Object.values(participantsObject)) {
    if (!participant) continue;

    const playerId = _getPlayerId(participant);
    if (!playerId) continue;

    next[playerId] = {
      playerId,
      sessionId: participant.session_id,
      get displayName() { return participant.user_name || t('shared.player'); },
      local: Boolean(participant.local),
      connected: true,
      muted: _isParticipantMuted(participant),
      audioTrack: _getAudioTrack(participant),
    };
  }

  return next;
}

// Daily allows one call object per window, even across game-page mounts.
let _destroyingCall = Promise.resolve();

export function useDailyVoice({
  roomCode,
  bearerToken,
  isGuest,
  canJoin,
}: UseDailyVoiceOptions): UseDailyVoiceReturn {
  const eligible = Boolean(roomCode && bearerToken && !isGuest && canJoin);
  const session = useRef<AbortController | null>(null);
  const callObjectRef = useRef<DailyCall | null>(null);
  const [participants, setParticipants] = useState<Record<string, VoiceParticipantState>>({});
  const [activeSpeakerSessionId, setActiveSpeakerSessionId] = useState<string | null>(null);
  const [status, setStatus] = useState<'idle' | 'joining' | 'joined' | 'leaving'>('idle');
  const [error, setError] = useLocalizedMessage();
  const isMicOn = Object.values(participants).some(participant => participant.local && !participant.muted);

  const endCall = useCallback(async () => {
    if (!session.current) return;
    session.current.abort();
    session.current = null;
    const call = callObjectRef.current;
    callObjectRef.current = null;
    setParticipants({});
    setActiveSpeakerSessionId(null);
    if (call) {
      setStatus('leaving');
      _destroyingCall = call.destroy().catch(() => {});
      await _destroyingCall;
    }
    if (!session.current) setStatus('idle');
  }, []);

  const joinVoice = useCallback(async () => {
    if (session.current) return;
    if (!eligible || !roomCode || !bearerToken) {
      setError(() => t(isGuest ? 'voice.guestHint' : 'voice.seatRequired'));
      return;
    }

    const attempt = new AbortController();
    session.current = attempt;
    setError(null);
    setStatus('joining');

    const microphoneFailed = () => {
      if (attempt.signal.aborted) return;
      setError(() => t('voice.microphoneUnavailable'));
      void endCall();
    };
    try {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      } catch {
        microphoneFailed();
        return;
      }
      const stopMicrophone = () => stream.getTracks().forEach(track => track.stop());
      if (attempt.signal.aborted) {
        stopMicrophone();
        return;
      }
      attempt.signal.addEventListener('abort', stopMicrophone, { once: true });
      const [microphone] = stream.getAudioTracks();
      if (!microphone || microphone.readyState === 'ended') {
        microphoneFailed();
        return;
      }
      microphone.addEventListener('ended', microphoneFailed, { once: true, signal: attempt.signal });
      const { default: Daily } = await import('@daily-co/daily-js');
      await _destroyingCall;
      if (attempt.signal.aborted) return;

      const call = Daily.createCallObject({
        activeSpeakerMode: true,
        audioSource: microphone,
        videoSource: false,
        startAudioOff: false,
        startVideoOff: true,
      });
      callObjectRef.current = call;
      const sync = () => {
        if (attempt.signal.aborted) return;
        const source = call.participants();
        if (source.local?.tracks.audio.state === 'blocked') {
          microphoneFailed();
          return;
        }
        setParticipants(_normalizeParticipants(source));
      };
      call.on('participant-joined', sync);
      call.on('participant-updated', sync);
      call.on('participant-left', sync);
      call.on('active-speaker-change', event => {
        if (!attempt.signal.aborted) setActiveSpeakerSessionId(event.activeSpeaker?.peerId ?? null);
      });
      call.on('camera-error', event => {
        if (event.errorMsg.audioOk !== true) microphoneFailed();
      });
      call.on('left-meeting', () => {
        if (!attempt.signal.aborted) void endCall();
      });
      call.on('error', event => {
        if (attempt.signal.aborted) return;
        setError(() => playerError(event.errorMsg, 'voice.unavailable'));
        void endCall();
      });
      call.on('nonfatal-error', event => {
        if (!attempt.signal.aborted) setError(() => playerError(event.errorMsg, 'voice.unavailable'));
      });

      const credentials = await joinRoomVoice(roomCode, bearerToken, attempt.signal);
      if (attempt.signal.aborted) return;
      await call.join({ url: credentials.roomUrl, token: credentials.meetingToken });
      if (attempt.signal.aborted) return;
      sync();
      if (!attempt.signal.aborted) setStatus('joined');
    } catch (cause) {
      if (attempt.signal.aborted) return;
      setError(() => cause instanceof Error && cause.name === 'NotAllowedError'
        ? t('voice.microphoneUnavailable') : playerError(cause, 'voice.unavailable'));
      await endCall();
    }
  }, [eligible, roomCode, bearerToken, isGuest, endCall, setError]);

  const leaveVoice = useCallback(() => {
    setError(null);
    return endCall();
  }, [endCall, setError]);

  const toggleMic = useCallback(() => {
    const call = callObjectRef.current;
    if (!call || status !== 'joined') return;
    setError(null);
    call.setLocalAudio(!isMicOn);
  }, [isMicOn, status, setError]);

  useEffect(() => {
    const disconnect = () => { void endCall(); };
    window.addEventListener('pagehide', disconnect);
    return () => {
      window.removeEventListener('pagehide', disconnect);
      disconnect();
      setError(null);
    };
  }, [eligible, roomCode, endCall, setError]);

  const activeSpeakerId = useMemo(
    () =>
      Object.values(participants).find(
        (participant) => participant.sessionId === activeSpeakerSessionId,
      )?.playerId ?? null,
    [activeSpeakerSessionId, participants],
  );

  const participantCount = useMemo(
    () => Object.keys(participants).length,
    [participants],
  );

  const remoteAudioParticipants = useMemo(
    () =>
      Object.values(participants).filter(
        (participant) => !participant.local && Boolean(participant.audioTrack),
      ),
    [participants],
  );

  const getSeatState = useCallback(
    (playerId: string | null | undefined): VoiceSeatState | null => {
      if (!playerId) return null;

      const participant = participants[playerId];
      if (!participant) return null;

      return {
        connected: participant.connected,
        muted: participant.muted,
        speaking: activeSpeakerId === playerId,
        local: participant.local,
      };
    },
    [activeSpeakerId, participants],
  );

  return {
    joinVoice,
    leaveVoice,
    toggleMic,
    clearError: () => setError(null),
    isJoined: status === 'joined',
    isJoining: status === 'joining',
    isLeaving: status === 'leaving',
    isMicOn,
    canJoin: eligible,
    participantCount,
    participants,
    remoteAudioParticipants,
    activeSpeakerId,
    error,
    getSeatState,
  };
}

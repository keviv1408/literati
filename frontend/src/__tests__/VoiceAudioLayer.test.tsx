import { act, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import VoiceAudioLayer from '@/components/VoiceAudioLayer';
import { GuestProvider } from '@/contexts/GuestContext';
import { SafetyProvider, useSafety } from '@/contexts/SafetyContext';

jest.mock('@/contexts/AccountContext', () => ({ useAccount: () => ({ session: null, loading: false }) }));
const mockPeople = ['kim', 'sam'].map(playerId => ({ playerId, sessionId: `${playerId}-session`, audioTrack: null }));
jest.mock('@/contexts/VoiceContext', () => ({ useVoice: () => ({ isJoined: true, remoteAudioParticipants: mockPeople }) }));

let safety!: ReturnType<typeof useSafety>;
function Probe() {
  const current = useSafety();
  useLayoutEffect(() => { safety = current; });
  return null;
}
const view = <GuestProvider><SafetyProvider><Probe /><VoiceAudioLayer /></SafetyProvider></GuestProvider>;
const _silent = () => screen.getAllByTestId<HTMLAudioElement>('voice-remote-audio')
  .filter(element => element.muted).map(element => element.dataset.playerId);

beforeEach(() => localStorage.clear());

it('mutes one player only, also after a reload', () => {
  const { unmount } = render(view);
  expect(_silent()).toEqual([]);
  act(() => safety.toggleMute('kim'));
  expect(_silent()).toEqual(['kim']);
  unmount();
  render(view);
  expect(_silent()).toEqual(['kim']);
  act(() => safety.toggleMute('kim'));
  expect(_silent()).toEqual([]);
});

it('mutes a blocked player, and an unblock brings back only what was not muted', () => {
  render(view);
  act(() => { safety.toggleMute('kim'); safety.syncBlocked(['kim', 'sam']); });
  expect(_silent()).toEqual(['kim', 'sam']);
  act(() => safety.syncBlocked([]));
  expect(_silent()).toEqual(['kim']);
});

it('starts without mutes when the saved list is broken', () => {
  localStorage.setItem('literati_muted_players', '{"kim":');
  render(view);
  expect(_silent()).toEqual([]);
});

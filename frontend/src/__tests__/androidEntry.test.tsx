import { useEffect, useState } from 'react';
import { render, screen } from '@testing-library/react';
import AndroidEntry from '@/app/page.android';

let mockQuery: string;

jest.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(mockQuery),
  usePathname: () => '/',
  useRouter: () => ({ push: jest.fn() }),
}));

jest.mock('@/app/page', () => ({
  __esModule: true,
  default: () => <div>home</div>,
}));

jest.mock('@/app/room/[roomCode]/page', () => ({
  __esModule: true,
  default: function Lobby({ params }: { params: Promise<{ roomCode: string }> }) {
    const [code, setCode] = useState('');
    useEffect(() => {
      void params.then(({ roomCode }) => setCode(roomCode));
    }, [params]);
    return <div>lobby:{code}</div>;
  },
}));

jest.mock('@/app/game/[room-id]/page', () => ({
  __esModule: true,
  default: function Game({ params }: { params: Promise<{ 'room-id': string }> }) {
    const [code, setCode] = useState('');
    useEffect(() => {
      void params.then(({ 'room-id': roomId }) => setCode(roomId));
    }, [params]);
    return <div>game:{code}</div>;
  },
}));

describe('Android entry', () => {
  it.each([
    ['room=ABC123', 'lobby:ABC123'],
    ['game=ABC123', 'game:ABC123'],
    ['room=ABC123&game=XYZ789', 'game:XYZ789'],
    ['room=ABC123&spectate=1', 'This page could not be found'],
    ['game=ABC123&spectatorToken=old', 'This page could not be found'],
    ['room=ABC123&spectator_token=old', 'This page could not be found'],
    ['game=ABC123&role=player&role=spectator', 'This page could not be found'],
    ['room=ABC123&ref=invite', 'lobby:ABC123'],
    ['room=', 'home'],
    ['', 'home'],
  ])('renders %s as %s', async (query, expected) => {
    mockQuery = query;
    render(<AndroidEntry />);
    expect(await screen.findByText(expected)).toBeInTheDocument();
  });
});

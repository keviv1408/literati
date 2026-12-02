'use client';

import { isRetiredRoomLink } from '@/lib/roomJoinInput';
import { useLanguage } from '@/hooks/useLanguage';
import { t } from '@/lib/i18n';
import NotFoundPage from '@/components/NotFoundPage';
import CardFan from '@/components/CardFan';
import { Suspense, useMemo } from 'react';
import { useSearchParams } from 'next/navigation';
import Home from './page';
import RoomLobbyPage from './room/[roomCode]/page';
import GamePage from './game/[room-id]/page';

function Entry() {
  const query = useSearchParams();
  const room = query.get('room');
  const game = query.get('game');
  // The page components take their code as a params promise and re-run on a new one.
  const roomParams = useMemo(() => Promise.resolve({ roomCode: room ?? '' }), [room]);
  const gameParams = useMemo(() => Promise.resolve({ 'room-id': game ?? '' }), [game]);
  if ((room || game) && isRetiredRoomLink(query)) return <NotFoundPage />;
  if (game) return <GamePage key={game} params={gameParams} />;
  if (room) return <RoomLobbyPage key={room} params={roomParams} />;
  return <Home />;
}

export default function AndroidEntry() {
  useLanguage();
  return (
    <Suspense fallback={
      <main role="status" className="flex min-h-dvh flex-col items-center justify-center gap-4 bg-felt text-paper">
        <CardFan />
        <span>{t('home.openingTheTable')}</span>
      </main>
    }>
      <Entry />
    </Suspense>
  );
}

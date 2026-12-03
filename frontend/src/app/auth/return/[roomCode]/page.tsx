'use client';

import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { useEffect } from 'react';
import { useLanguage } from '@/hooks/useLanguage';
import { t } from '@/lib/i18n';

export default function ReturnToLobby() {
  useLanguage();
  const { roomCode } = useParams<{ roomCode: string }>();
  const query = useSearchParams();
  const router = useRouter();
  const validRoom = /^[a-z0-9]{6}$/i.test(roomCode);
  const path = validRoom ? `/room/${roomCode.toUpperCase()}` : '/';
  const destination = query.get('signin') === 'failed' ? path + '?signin=failed' : path;

  // A server redirect to a room invite can send Android players back into the guest app.
  useEffect(() => { router.replace(destination); }, [destination, router]);

  return <main className="grid min-h-dvh place-items-center bg-felt-glow text-paper">
    <Link href={destination} className="inline-flex min-h-11 items-center text-gold underline">
      {validRoom ? t('home.returnToYourRoom') : t('stats.backHome')}
    </Link>
  </main>;
}

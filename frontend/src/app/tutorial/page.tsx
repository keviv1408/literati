'use client';

import { useRouter } from 'next/navigation';
import PracticeSession from '@/components/PracticeHand';

export default function TutorialPage() {
  const router = useRouter();
  return <PracticeSession returnTo="home" onExit={() => router.replace('/')} />;
}

'use client';

import { useLanguage } from '@/hooks/useLanguage';
import { useRouter } from 'next/navigation';
import PracticeSession from '@/components/PracticeHand';

export default function TutorialPage() {
  useLanguage();
  const router = useRouter();
  return <PracticeSession returnTo="home" onExit={() => router.replace('/')} />;
}

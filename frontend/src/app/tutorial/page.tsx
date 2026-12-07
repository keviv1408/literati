'use client';

import { Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useLanguage } from '@/hooks/useLanguage';
import PracticeSession from '@/components/PracticeHand';
import { ALL_AVATAR_IDS } from '@/utils/avatar';

export default function TutorialPage() {
  return <Suspense fallback={null}><Tutorial /></Suspense>;
}

function Tutorial() {
  useLanguage();
  const router = useRouter();
  const params = useSearchParams();
  const id = params.get('avatar') ?? '';
  const storyAvatar = params.get('portraits') === 'story' ? (ALL_AVATAR_IDS.includes(id) ? id : 'avatar-3') : undefined;
  return <PracticeSession returnTo="home" storyAvatar={storyAvatar} onExit={() => router.replace('/')} />;
}

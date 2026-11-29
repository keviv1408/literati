'use client';

import { useState, useCallback } from 'react';
import { useLanguage } from '@/hooks/useLanguage';

type MessageFormatter = (() => string | null) | null;

export function useLocalizedMessage() {
  useLanguage();
  const [format, setFormat] = useState<MessageFormatter>(null);
  const setMessage = useCallback((next: MessageFormatter) => setFormat(() => next), []);
  return [format?.() ?? null, setMessage] as const;
}

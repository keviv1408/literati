import { t } from '@/lib/i18n';
import React from 'react';

interface LobbyStartControlProps {
  isHost: boolean;
  hostName: string | null;
  children: React.ReactNode;
}

export function LobbyStartControl({ isHost, hostName, children }: LobbyStartControlProps) {
  if (isHost) return <>{children}</>;
  return (
    <p className="text-xs text-paper-muted text-center" role="status" data-testid="waiting-for-host">
      {hostName ? t('lobby.waitingForHost', { name: hostName }) : t('lobby.waitingForAHost')}
    </p>
  );
}

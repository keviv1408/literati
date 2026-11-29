import { t } from '@/lib/i18n';

import type { CSSProperties } from 'react';
import type { TableAsk } from '@/hooks/useAskResultAnimations';
import PlayingCard from './PlayingCard';

export default function AskedCardFan({ ask }: { ask: TableAsk }) {
  return (
    <div className="asked-card-fan" aria-label={t('asks.AskedCardFan.requestedCards')}>
      {ask.cards.map((card, index) => {
        const offset = index - (ask.cards.length - 1) / 2;
        const denied = card === ask.denied;
        return (
          <div key={card} className="asked-card-leaf" style={{
            '--offset': offset,
            '--tilt': offset * 6.5 + 'deg',
            '--drop': Math.abs(offset) * 3 + 'px',
          } as CSSProperties}>
            <div className={denied && ask.exitMs ? 'asked-card-face denied-card-exit' : 'asked-card-face'}
              style={ask.exitMs ? { '--denial-ms': ask.exitMs + 'ms' } as CSSProperties : undefined}>
              <PlayingCard cardId={card} size="lg" />
              {denied && <span className="asked-card-no">{t('asks.AskedCardFan.no')}</span>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

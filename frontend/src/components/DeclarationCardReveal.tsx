import { t } from '@/lib/i18n';

import Translate from '@/components/Translate';

import PlayingCard from '@/components/PlayingCard';
import {
  buildDeclarationSeatRevealMap,
  buildSuccessfulDeclarationSeatRevealMap,
} from '@/lib/declarationSeatReveal';
import type { DeclarationReveal, GamePlayer } from '@/types/game';
import type { CardRemovalVariant } from '@/types/room';

interface DeclarationCardRevealProps {
  reveal: DeclarationReveal | null;
  players: GamePlayer[];
  variant: CardRemovalVariant;
}

export default function DeclarationCardReveal({ reveal, players, variant }: DeclarationCardRevealProps) {
  if (!reveal) return null;
  const cardsByHolder = 'actualHolders' in reveal
    ? buildDeclarationSeatRevealMap(reveal, players, variant)
    : buildSuccessfulDeclarationSeatRevealMap(reveal, variant);
  if (!cardsByHolder.size) return null;

  return (
    <section className="declaration-reveal" aria-label={t('declarations.DeclarationCardReveal.declaredCardsByActualHolder')}>
      <div className="reveal-holders">
        {Array.from(cardsByHolder, ([holderId, cards]) => {
          const name = players.find(player => player.playerId === holderId)?.displayName ?? holderId;
          return cards.map(({ cardId, isWrong, claimedByName }) => (
            <figure className="reveal-card" key={cardId}>
              <PlayingCard cardId={cardId} size="sm" />
              <figcaption>
                <span className="reveal-holder">
                  <span aria-hidden="true">✓ </span>
                  <Translate i18nKey="declarations.heldBy" values={{ name }} components={{ hint: <span className="sr-only" /> }} />
                </span>
                {isWrong && (
                  <span className="reveal-guess">
                    <Translate i18nKey="declarations.guessedFor" values={{ name: claimedByName ?? t('game.labels.unknown') }} components={{ hint: <span className="sr-only" />, name: <s /> }} />
                  </span>
                )}
              </figcaption>
            </figure>
          ));
        })}
      </div>
    </section>
  );
}

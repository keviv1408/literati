import { useEffect, type CSSProperties } from 'react';
import { OPEN_MENU } from '@/components/InlineDeclareTray';
import PlayingCard from '@/components/PlayingCard';
import Translate from '@/components/Translate';
import { compareDeclaration, WON_SET_GATHER_MS } from '@/lib/declarationSeatReveal';
import { t } from '@/lib/i18n';
import { cardLabel, halfSuitLabel, SUIT_SYMBOLS, type CardSuit, type DeclarationReveal, type GamePlayer } from '@/types/game';
import type { CardRemovalVariant } from '@/types/room';

interface DeclarationCardRevealProps {
  reveal: DeclarationReveal;
  players: GamePlayer[];
  variant: CardRemovalVariant;
  viewerId?: string | null;
  onClose?: () => void;
}

export default function DeclarationCardReveal({ reveal, players, variant, viewerId, onClose }: DeclarationCardRevealProps) {
  const { correct, total, missed, correctByHolder } = compareDeclaration(reveal, variant);
  const suit = reveal.halfSuitId.split('_')[1] as CardSuit;
  const isDeclarer = viewerId === reveal.declarerId;

  useEffect(() => {
    if (!onClose) return;
    function _escape(event: KeyboardEvent) {
      // A menu, dialog or tray that is open as well closes first.
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector(`${OPEN_MENU}, dialog[open], .action-tray`)) return;
      event.preventDefault();
      onClose?.();
    }
    document.addEventListener('keydown', _escape, true);
    return () => document.removeEventListener('keydown', _escape, true);
  }, [onClose]);

  function _name(id: string | undefined) {
    if (!id) return t('game.labels.unknown');
    if (id === viewerId) return t('declarations.DeclareModal.you');
    return players.find(player => player.playerId === id)?.displayName ?? id;
  }

  const declaredBy = isDeclarer ? t('declarations.result.youDeclared')
    : t('declarations.result.playerDeclared', { name: _name(reveal.declarerId) });

  return (
    <section className="declaration-reveal" onClick={onClose} style={{ '--gather-at': `${WON_SET_GATHER_MS}ms` } as CSSProperties} aria-label={t('declarations.DeclarationCardReveal.declaredCardsByActualHolder')}>
      <header className="reveal-header" aria-live="polite">
        <h2>
          <span><span className="reveal-suit" aria-hidden="true">{SUIT_SYMBOLS[suit]}</span> {halfSuitLabel(reveal.halfSuitId)}</span>
          <span className="reveal-count">{t('declarations.result.countCorrect', { correct, total })}</span>
        </h2>
        <p data-team={reveal.winningTeam}>
          {!isDeclarer && !missed.length && <span className="reveal-declarer">{declaredBy} · </span>}
          {missed.length > 0 && <span className="reveal-declarer">{t('declarations.result.allMustBeRight')} · </span>}
          {t('declarations.result.point', { team: reveal.winningTeam })}
        </p>
      </header>
      {missed.length > 0 && (
        <table className="reveal-misses">
          <caption>{t('declarations.result.missedCards')}</caption>
          <thead><tr>
            <th scope="col">{t('declarations.result.card')}</th>
            <th scope="col">{declaredBy}</th>
            <th scope="col">{t('declarations.result.actualHolder')}</th>
          </tr></thead>
          <tbody>
            {missed.map(({ card, claimed, holder }) => (
              <tr key={card}>
                <th scope="row"><div className="reveal-rank">
                  <PlayingCard cardId={card} size="sm" /><span aria-hidden="true">{cardLabel(card)}</span>
                </div></th>
                <td className="reveal-claimed">{_name(claimed)}</td>
                <td className="reveal-actual">{_name(holder)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {correctByHolder.size > 0 && (
        <div className="reveal-correct">
          <h3><span aria-hidden="true">✓ </span>{t('declarations.result.correctGuesses')}</h3>
          <ul>
            {Array.from(correctByHolder, ([holder, cards]) => (
              <li key={holder}>
                {missed.length ? cards.map(cardLabel).join(' ') : (
                  <div className="reveal-faces">{cards.map(card => <PlayingCard key={card} cardId={card} size="sm" />)}</div>
                )}
                <span aria-hidden="true"> → </span>
                <strong><Translate i18nKey="declarations.heldBy" values={{ name: _name(holder) }}
                  components={{ hint: <span className="sr-only" /> }} /></strong>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

import { i18n, t } from '@/lib/i18n';

import { Fragment, type ReactNode } from 'react';
import LegacyMoveSummary from '@/components/LegacyMoveSummary';
import Translate from '@/components/Translate';

import { cardLabel, parseCard, SUIT_NAMES, type CardId, type CardSuit, type GamePlayer, type MovePresentation } from '@/types/game';

function _teamClass(teamId?: 1 | 2): string {
  if (!teamId) return 'text-slate-800 font-semibold';
  return teamId === 1 ? 'name-coral font-semibold' : 'text-violet-700 font-semibold';
}

function _suitClass(suit: CardSuit): string {
  return suit === 'h' || suit === 'd' ? 'text-red-600 font-semibold' : 'text-slate-900 font-semibold';
}

function _cards(cardIds: CardId[]): ReactNode {
  return new Intl.ListFormat(i18n.resolvedLanguage ?? 'en', { type: 'conjunction' }).formatToParts(cardIds).map(({ type, value }, index) => (
    <Fragment key={index}>
      {type === 'literal' ? value : <span className={_suitClass(parseCard(value).suit)}>{cardLabel(value)}</span>}
    </Fragment>
  ));
}

function _askMark(received: boolean) {
  return <span aria-hidden="true" className="ask-result-mark" data-ask-result={received ? 'received' : 'denied'} />;
}

export default function MoveSummaryContent({ message, players = [] }: {
  message: MovePresentation | null | undefined;
  players?: GamePlayer[];
}) {
  if (!message) return null;
  if (typeof message === 'string') {
    if (message === 'All human players disconnected, so the game was abandoned.') return t('moves.abandoned');
    if (message === 'The last player left the game.') return t('moves.lastPlayerLeft');
    if (message === 'Unknown move') return t('moves.unknown');
    return <LegacyMoveSummary message={message} players={players} />;
  }
  const _name = (id: string) => {
    const player = players.find(player => player.playerId === id);
    return <span className={_teamClass(player?.teamId)}>{player?.displayName ?? t('game.labels.player')}</span>;
  };

  if (message.type === 'declaration') {
    const [tier, suit] = message.halfSuitId.split('_');
    const outcome = message.timedOut ? 'timedOut' : message.correct ? 'correct' : 'incorrect';
    return <Translate i18nKey={'moves.declaration.' + outcome}
      values={{ tier: t(tier === 'low' ? 'game.labels.low' : 'game.labels.high'), suit: SUIT_NAMES[suit as CardSuit] ?? suit, team: message.winningTeam }}
      components={{
        name: _name(message.declarerId),
        action: <span className="text-slate-700" />,
        tier: <span className="font-semibold text-slate-800" />,
        suit: <span className={_suitClass(suit as CardSuit)} />,
        separator: <span className="text-slate-600" />,
        outcome: <span className={message.correct ? 'text-emerald-700 font-semibold' : 'text-rose-700 font-semibold'} />,
        score: <span className={_teamClass(message.winningTeam)} />,
      }} />;
  }

  const cards = message.type === 'ask' ? [message.cardId] : message.requestedCardIds;
  const received = message.type === 'ask' ? (message.success ? cards : []) : message.successfulCardIds;
  const denied = message.type === 'ask' ? (message.success ? [] : cards) : message.deniedCardIds;
  const pending = message.type === 'ask_summary' && message.pending;
  const inProgress = message.type === 'ask_summary' && message.inProgress;
  const mixed = received.length > 0 && denied.length > 0;
  const outcome = pending ? 'pending' : mixed ? 'mixed' : received.length ? inProgress ? 'receivedCards' : cards.length === 1 ? 'receivedOne' : 'receivedMany' : 'denied';
  return <Translate i18nKey={'moves.ask.' + outcome} components={{
    asker: _name(message.askerId), target: _name(message.targetId),
    action: <span className="text-slate-700" />, separator: <span className="text-slate-600" />,
    cards: <>{_cards(cards)}</>, receivedCards: <>{_cards(received)}</>, deniedCards: <>{_cards(denied)}</>,
    received: <span className="text-emerald-700 font-semibold whitespace-nowrap" />,
    denied: <span className="text-rose-700 font-semibold whitespace-nowrap" />,
    receivedMark: _askMark(true), deniedMark: _askMark(false),
  }} />;
}

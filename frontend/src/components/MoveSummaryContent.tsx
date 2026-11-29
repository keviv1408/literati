import { Fragment, type ReactNode } from 'react';
import { cardLabel, parseCard, SUIT_NAMES, type CardId, type CardSuit, type GamePlayer, type MovePresentation } from '@/types/game';

function _teamClass(teamId?: 1 | 2): string {
  if (!teamId) return 'text-slate-800 font-semibold';
  return teamId === 1 ? 'name-coral font-semibold' : 'text-violet-700 font-semibold';
}

function _suitClass(suit: CardSuit): string {
  return suit === 'h' || suit === 'd'
    ? 'text-red-600 font-semibold'
    : 'text-slate-900 font-semibold';
}

function _cards(cardIds: CardId[]): ReactNode {
  return cardIds.map((cardId, index) => (
    <Fragment key={`${cardId}-${index}`}>
      {index > 0 && (index === cardIds.length - 1 ? (index === 1 ? ' and ' : ', and ') : ', ')}
      <span className={_suitClass(parseCard(cardId).suit)}>{cardLabel(cardId)}</span>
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
  if (!message || typeof message === 'string') return message ?? null;
  const _name = (id: string) => {
    const player = players.find(player => player.playerId === id);
    return <span className={_teamClass(player?.teamId)}>{player?.displayName ?? 'Player'}</span>;
  };

  if (message.type === 'declaration') {
    const [tier, suit] = message.halfSuitId.split('_');
    return <>
      {_name(message.declarerId)}
      <span className="text-slate-700">{message.timedOut ? ' ran out of time declaring ' : ' declared '}</span>
      <span className="font-semibold text-slate-800">{tier === 'low' ? 'Low' : 'High'}</span>{' '}
      <span className={_suitClass(suit as CardSuit)}>{SUIT_NAMES[suit as CardSuit] ?? suit}</span>
      <span className="text-slate-600"> — </span>
      {!message.timedOut && <>
        <span className={message.correct ? 'text-emerald-700 font-semibold' : 'text-rose-700 font-semibold'}>
          {message.correct ? 'correct!' : 'incorrect!'}
        </span>{' '}
      </>}
      <span className={_teamClass(message.winningTeam)}>Team {message.winningTeam} scores</span>
    </>;
  }

  const cards = message.type === 'ask' ? [message.cardId] : message.requestedCardIds;
  const received = message.type === 'ask' ? (message.success ? cards : []) : message.successfulCardIds;
  const denied = message.type === 'ask' ? (message.success ? [] : cards) : message.deniedCardIds;
  const pending = message.type === 'ask_summary' && message.pending;
  const inProgress = message.type === 'ask_summary' && message.inProgress;
  const mixed = received.length > 0 && denied.length > 0;
  return <>
    {_name(message.askerId)}<span className="text-slate-700"> asked </span>
    {_name(message.targetId)}<span className="text-slate-700"> for </span>
    {_cards(cards)}
    {pending ? <span className="text-slate-600"> - ?</span> : <>
      <span className="text-slate-600"> — </span>
      {received.length > 0 && <span className="text-emerald-700 font-semibold whitespace-nowrap">
        {mixed || inProgress ? <>got {_cards(received)}</> : cards.length === 1 ? 'got it' : 'got them'}
        {_askMark(true)}
      </span>}
      {mixed && <span className="text-slate-600">; </span>}
      {denied.length > 0 && <span className="text-rose-700 font-semibold whitespace-nowrap">
        denied{mixed && <> {_cards(denied)}</>}{_askMark(false)}
      </span>}
    </>}
  </>;
}

import type { GamePlayer } from '@/types/game';

function _teamNameClass(teamId?: 1 | 2): string {
  if (!teamId) return 'text-slate-800 font-semibold';
  return teamId === 1 ? 'name-coral font-semibold' : 'text-violet-700 font-semibold';
}

function _suitClassFromSymbol(symbol: string): string {
  return symbol === '♥' || symbol === '♦'
    ? 'text-red-600 font-semibold'
    : 'text-slate-900 font-semibold';
}

function _suitClassFromWord(word: string): string {
  const normalized = word.toLowerCase();
  return normalized === 'hearts' || normalized === 'diamonds'
    ? 'text-red-600 font-semibold'
    : 'text-slate-900 font-semibold';
}

function _renderCardToken(cardToken: string) {
  const suit = cardToken.slice(-1);
  if (!['♠', '♥', '♦', '♣'].includes(suit)) {
    return <span className="font-semibold text-slate-900">{cardToken}</span>;
  }
  return <span className={_suitClassFromSymbol(suit)}>{cardToken}</span>;
}

function _renderCardText(text: string) {
  const parts = text.split(/((?:A|K|Q|J|10|[2-9])[♠♥♦♣])/g);
  return parts.map((part, index) => {
    if (!part) return null;
    if (/^(?:A|K|Q|J|10|[2-9])[♠♥♦♣]$/.test(part)) {
      return <span key={`${part}-${index}`}>{_renderCardToken(part)}</span>;
    }
    return <span key={`${part}-${index}`}>{part}</span>;
  });
}

function _renderHalfSuitLabel(label: string) {
  const m = label.match(/^(Low|High)(\s+)(Spades|Hearts|Diamonds|Clubs)$/i);
  if (!m) return <span className="font-semibold text-slate-900">{label}</span>;
  const [, tier, spacing, suitWord] = m;
  return (
    <>
      <span className="font-semibold text-slate-800">{tier}</span>{spacing}
      <span className={_suitClassFromWord(suitWord)}>{suitWord}</span>
    </>
  );
}

function _renderTeamScoreText(teamScoreText: string) {
  const m = teamScoreText.match(/^Team ([12]) scores$/);
  if (!m) return <span className="font-semibold text-slate-800">{teamScoreText}</span>;
  const teamId = Number(m[1]) as 1 | 2;
  return <span className={_teamNameClass(teamId)}>{teamScoreText}</span>;
}

function _renderName(name: string, nameToTeam: Map<string, 1 | 2>) {
  return <span className={_teamNameClass(nameToTeam.get(name))}>{name}</span>;
}

function _askMark(received: boolean) {
  return <span aria-hidden="true" className="ask-result-mark" data-ask-result={received ? 'received' : 'denied'} />;
}

export default function LegacyMoveSummary({ message, players = [] }: {
  message: string;
  players?: GamePlayer[];
}) {
  // Legacy snapshots retain their original language and spacing.
  const nameToTeam = new Map(players.map(player => [player.displayName, player.teamId]));
  const askMixedMatch = message.match(/^(.*?)( asked )(.*?)( for )(.*?)( — )(got )(.*?)(; )(denied )(.*?)$/);
  if (askMixedMatch) {
    const [, asker, action, target, request, requestedCards, separator, got, gotCards, join, denied, deniedCards] = askMixedMatch;
    return (
      <>
        {_renderName(asker, nameToTeam)}
        <span className="text-slate-700">{action}</span>
        {_renderName(target, nameToTeam)}
        <span className="text-slate-700">{request}</span>
        {_renderCardText(requestedCards)}
        <span className="text-slate-600">{separator}</span>
        <span className="text-emerald-700 font-semibold">{got}</span>
        {_renderCardText(gotCards)}{_askMark(true)}
        <span className="text-slate-600">{join}</span>
        <span className="text-rose-700 font-semibold">{denied}</span>
        {_renderCardText(deniedCards)}{_askMark(false)}
      </>
    );
  }

  const askMatch = message.match(/^(.*?)( asked )(.*?)( for )(.*?)( — )(got it|got them|denied|got .+)$/);
  if (askMatch) {
    const [, asker, action, target, request, requestedCards, separator, outcome] = askMatch;
    const received = outcome !== 'denied';
    const outcomeClass = received
      ? 'text-emerald-700 font-semibold'
      : 'text-rose-700 font-semibold';
    return (
      <>
        {_renderName(asker, nameToTeam)}
        <span className="text-slate-700">{action}</span>
        {_renderName(target, nameToTeam)}
        <span className="text-slate-700">{request}</span>
        {_renderCardText(requestedCards)}
        <span className="text-slate-600">{separator}</span>
        <span className={`${outcomeClass} whitespace-nowrap`}>{_renderCardText(outcome)}{_askMark(received)}</span>
      </>
    );
  }

  const askPreviewMatch = message.match(/^(.*?)( asked )(.*?)( for )(.*?)$/);
  if (askPreviewMatch) {
    const [, asker, action, target, request, requestedCards] = askPreviewMatch;
    return (
      <>
        {_renderName(asker, nameToTeam)}
        <span className="text-slate-700">{action}</span>
        {_renderName(target, nameToTeam)}
        <span className="text-slate-700">{request}</span>
        {_renderCardText(requestedCards)}
      </>
    );
  }

  const declareMatch = message.match(/^(.*?)( declared )(.*?)( — )(correct!|incorrect!)( )(Team [12] scores)$/);
  if (declareMatch) {
    const [, declarer, action, halfSuitText, separator, verdict, spacing, teamScore] = declareMatch;
    const verdictClass = verdict.toLowerCase().startsWith('correct')
      ? 'text-emerald-700 font-semibold'
      : 'text-rose-700 font-semibold';
    return (
      <>
        {_renderName(declarer, nameToTeam)}
        <span className="text-slate-700">{action}</span>
        {_renderHalfSuitLabel(halfSuitText)}
        <span className="text-slate-600">{separator}</span>
        <span className={verdictClass}>{verdict}</span>
        <span className="text-slate-700">{spacing}</span>
        {_renderTeamScoreText(teamScore)}
      </>
    );
  }

  const timeoutDeclMatch = message.match(/^(.*?)( ran out of time declaring )(.*?)( — )(Team [12] scores)$/);
  if (timeoutDeclMatch) {
    const [, declarer, action, halfSuitText, separator, teamScore] = timeoutDeclMatch;
    return (
      <>
        {_renderName(declarer, nameToTeam)}
        <span className="text-slate-700">{action}</span>
        {_renderHalfSuitLabel(halfSuitText)}
        <span className="text-slate-600">{separator}</span>
        {_renderTeamScoreText(teamScore)}
      </>
    );
  }

  return message;
}

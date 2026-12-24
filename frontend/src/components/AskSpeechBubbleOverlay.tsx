'use client';
import { askQuestionKey, englishAskParts } from '@/lib/tableSpeech';
import { hasLegendaryVoice, legendaryAskClip, legendaryCaption } from '@/lib/tableVoice';
import { i18n } from '@/lib/i18n';
import { getAvatarCreature } from '@/utils/avatar';

import japaneseAsks from '@/locales/ja-avatar-asks.json';
import frenchVoices from '@/locales/fr-avatar-voices.json';
import portugueseVoices from '@/locales/pt-BR-avatar-voices.json';
import spanishAsks from '@/locales/es-avatar-asks.json';
import Translate from '@/components/Translate';
import { useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { cardLabel, parseCard, SUIT_COLORS, SUIT_NAMES, type CardId, type GamePlayer } from '@/types/game';

export type AskSpeechBubbleState = { seat: HTMLElement; text: string } & (
  | { variant: 'ask'; voiceEventId?: string; cards: CardId[]; askerId?: string; targetName?: string; askPatternSeed?: number }
  | { variant: 'given' | 'denied' | 'declared'; replyCard?: CardId; replyClip?: string; replyAudioUrl?: string; clearGrab?: boolean;
      /** Who recorded the line at `replyAudioUrl`, and its text alone. */
      replySpeakerId?: string; replyLine?: string }
);

const SPANISH_RANKS = ['el as', 'el dos', 'el tres', 'el cuatro', 'el cinco', 'el seis', 'el siete',
  'el ocho', 'el nueve', 'el diez', 'la jota', 'la reina', 'el rey'];

const PORTUGUESE_RANKS = ['ás', 'dois', 'três', 'quatro', 'cinco', 'seis', 'sete', 'oito',
  'nove', 'dez', 'valete', 'dama', 'rei'];

function _renderCards(cards: CardId[], ranks?: readonly string[]) {
  return new Intl.ListFormat(i18n.resolvedLanguage ?? 'en', { type: 'conjunction' }).formatToParts(cards).map(({ type, value }) => {
    if (type === 'literal') return value;
    const { rank, suit } = parseCard(value);
    return (
      <span key={value} className={`whitespace-nowrap rounded-sm bg-amber-50 px-0.5 font-semibold ${SUIT_COLORS[suit]}`}>
        {ranks ? ranks[rank - 1] + ' de ' + SUIT_NAMES[suit] : cardLabel(value)}
      </span>
    );
  });
}

const VARIANT_CLASSES: Record<AskSpeechBubbleState['variant'], string> = {
  ask: 'border-amber-300/70 text-amber-50',
  given: 'border-emerald-400/70 text-emerald-50',
  denied: 'border-rose-400/70 text-rose-50',
  declared: 'border-emerald-400/70 text-emerald-50',
};

function _renderAsk(bubble: Extract<AskSpeechBubbleState, { variant: 'ask' }>, players?: readonly GamePlayer[]) {
  const language = i18n.resolvedLanguage;
  const asker = players?.find(player => player.playerId === bubble.askerId);
  const creature = asker ? getAvatarCreature(asker.avatarId, asker.displayName) : 'raccoon';
  if (hasLegendaryVoice(creature)) {
    if (language === 'en' && bubble.cards.length === 1) return legendaryCaption(legendaryAskClip(creature, bubble));
    return <Translate i18nKey={askQuestionKey(bubble)} values={{ name: bubble.targetName }}
      components={{ cards:<>{_renderCards(bubble.cards)}</> }} />;
  }
  if (language === 'fr' && bubble.cards.length === 1 && bubble.askerId) {
    const { rank, suit } = parseCard(bubble.cards[0]);
    const label = frenchVoices.card.replace('{rank}', frenchVoices.ranks[rank - 1]).replace('{suit}', frenchVoices.suits[suit]);
    const [opening, ending] = frenchVoices.cast[creature].ask.split('{card}');
    const address = bubble.targetName ? bubble.targetName + ', ' + opening[0].toLowerCase() + opening.slice(1) : opening;
    return <>{address}<span className={`whitespace-nowrap rounded-sm bg-amber-50 px-0.5 font-semibold ${SUIT_COLORS[suit]}`}>
      {label}
    </span>{ending}</>;
  }
  if ((language === 'es' || language === 'pt-BR') && bubble.cards.length === 1) {
    const { rank } = parseCard(bubble.cards[0]);
    const cards = _renderCards(bubble.cards, language === 'es' ? SPANISH_RANKS : PORTUGUESE_RANKS);
    const question = language === 'es' ? spanishAsks[creature]
      : portugueseVoices[creature].ask.replace('{article}', rank === 12 ? 'a' : 'o');
    const [opening, ending] = question.split('{card}');
    const address = bubble.targetName ? bubble.targetName + ', ' + opening.replace(/[A-Z]/, letter => letter.toLowerCase()) : opening;
    return <>{address}{cards}{ending}</>;
  }
  const cards = _renderCards(bubble.cards);
  if (language === 'ja' && asker && bubble.cards.length === 1) {
    const [opening, ending] = japaneseAsks[creature].split('{card}');
    return <>{bubble.targetName && bubble.targetName + '、'}{opening}{cards}{ending}</>;
  }
  const parts = i18n.resolvedLanguage === 'en' && asker && englishAskParts(bubble, getAvatarCreature(asker.avatarId, asker.displayName));
  if (parts) return <>{parts[0]}{cards}{parts[1]}</>;
  return <Translate i18nKey={askQuestionKey(bubble)} values={{ name: bubble.targetName }}
    components={{ cards: <>{cards}</> }} />;
}

export default function AskSpeechBubbleOverlay({ bubble, players }: { bubble: AskSpeechBubbleState; players?: readonly GamePlayer[] }) {
  const { seat, text, variant } = bubble;
  const space = seat.closest<HTMLElement>('.game-table-space');
  const bodyRef = useRef<HTMLDivElement>(null);
  const tailRef = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    const tail = tailRef.current;
    if (!space || !body || !tail) return;
    const avatar = seat.querySelector('.speech-avatar') ?? seat;
    const position = () => {
      const bounds = space.getBoundingClientRect();
      const face = avatar.getBoundingClientRect();
      const seatBox = seat.getBoundingClientRect();
      const side = getComputedStyle(seat).getPropertyValue('--speech-side').trim();
      if (side === 'left' || side === 'right') {
        const right = side === 'right';
        // A long name stands out past its tile.
        const neighbors = space.querySelectorAll(`.game-table-seat[data-seat-side="${side}"] :is([data-seat-index], .seat-name)`);
        const edges = Array.from(neighbors, tile => tile.getBoundingClientRect());
        const room = right ? Math.min(bounds.right, ...edges.map(edge => edge.left)) - seatBox.right
          : seatBox.left - Math.max(bounds.left, ...edges.map(edge => edge.right));
        if (room >= 136) {
          body.style.maxWidth = `min(22rem, ${room - 16}px)`;
          const box = body.getBoundingClientRect();
          const middle = face.top + face.height / 2 - bounds.top;
          const top = Math.max(0, Math.min(middle - box.height / 2, bounds.height - box.height));
          body.style.left = `${(right ? seatBox.right + 8 : seatBox.left - 8 - box.width) - bounds.left}px`;
          body.style.top = `${top}px`;
          body.dataset.placement = side;
          tail.style.left = right ? '0' : '100%';
          tail.style.top = `${middle - top}px`;
          return;
        }
      }
      body.style.removeProperty('max-width');
      tail.style.removeProperty('top');
      const box = body.getBoundingClientRect();
      const center = face.left + face.width / 2 - bounds.left;
      const left = Math.max(0, Math.min(center - box.width / 2, bounds.width - box.width));
      // The rotated 12px tail reaches 8px beyond the body to touch the avatar.
      const clearGrab = bubble.variant === 'given' && bubble.clearGrab;
      const seatCenter = seatBox.top - bounds.top + seatBox.height / 2;
      const gap = 68;
      const above = clearGrab
        ? seatCenter < bounds.height / 2
        : face.top - bounds.top - box.height >= 8 && !seat.closest('[data-upper-seat]');
      const top = clearGrab ? (above ? seatCenter - gap - box.height : seatCenter + gap)
        : above ? face.top - bounds.top - box.height - 8 : face.bottom - bounds.top + 8;
      body.style.left = `${left}px`;
      body.style.top = `${clearGrab ? Math.max(0, Math.min(top, bounds.height - box.height)) : top}px`;
      body.dataset.placement = above ? 'above' : 'below';
      tail.style.left = `${Math.max(12, Math.min(center - left, box.width - 12))}px`;
    };

    position();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(position);
    for (const element of [space, avatar, seat, body]) observer?.observe(element);
    window.addEventListener('resize', position);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', position);
    };
  }, [space, seat, bubble]);

  if (!space) return null;
  return createPortal(
    <div className="pointer-events-none absolute inset-0 z-50 overflow-hidden" aria-hidden="true" data-testid={`${variant}-speech-bubble-overlay`}>
      <div
        ref={bodyRef}
        className={`group absolute w-max max-w-[min(18rem,100%)] rounded-2xl border bg-slate-950 px-3 py-1.5 text-center text-sm leading-tight font-medium wrap-anywhere shadow-lg sm:max-w-[min(22rem,100%)] ${VARIANT_CLASSES[variant]}`}
        data-testid={`${variant}-speech-bubble`}
      >
        <span data-testid={`${variant}-speech-bubble-text`}>
          {bubble.variant === 'ask' ? _renderAsk(bubble, players) : text}
        </span>
        <span
          ref={tailRef}
          className="absolute -top-1.5 h-3 w-3 -translate-x-1/2 rotate-45 border border-inherit border-r-0 border-b-0 bg-slate-950 group-data-[placement=above]:top-auto group-data-[placement=above]:-bottom-1.5 group-data-[placement=above]:rotate-[225deg] group-data-[placement=right]:-translate-y-1/2 group-data-[placement=right]:-rotate-45 group-data-[placement=left]:-translate-y-1/2 group-data-[placement=left]:rotate-[135deg]"
        />
      </div>
    </div>,
    space,
  );
}

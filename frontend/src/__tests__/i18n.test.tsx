import { render, screen } from '@testing-library/react';
import { createInstance } from 'i18next';
import { renderToString } from 'react-dom/server';
import { i18n, t } from '@/lib/i18n';
import Translate from '@/components/Translate';
import MoveSummaryContent from '@/components/MoveSummaryContent';
import type { GamePlayer } from '@/types/game';

it('loads bundled English synchronously with English fallback', () => {
  expect(i18n.isInitialized).toBe(true);
  expect(i18n.options.supportedLngs).toContain('en');
  expect(t('shared.player')).toBe('Player');
  expect(i18n.getFixedT('unsupported')('shared.player')).toBe('Player');
  expect(t('shared.cardCount', { count: 1 })).toBe('1 card');
  expect(t('shared.cardCount', { count: 2 })).toBe('2 cards');
});

it('keeps player content as text when rich slots change order', () => {
  const instance = createInstance();
  void instance.init({ lng: 'en', initAsync: false, resources: { en: { translation: {
    reordered: '<outcome>received</outcome> <card/> from <player/>',
  } } }, interpolation: { escapeValue: false } });
  render(<Translate i18n={instance} i18nKey="reordered" components={{
    player: <span className="player">{'<img src=x onerror=alert(1)> asked Bob for'}</span>,
    card: <span className="card">9♥</span>, outcome: <strong className="outcome" />,
  }} />);
  expect(screen.getByText('9♥')).toHaveClass('card');
  expect(screen.getByText('received')).toHaveClass('outcome');
  expect(screen.getByText('<img src=x onerror=alert(1)> asked Bob for')).toHaveClass('player');
  expect(document.querySelector('img')).toBeNull();
  expect(document.body.textContent).toContain('received 9♥ from <img');
});

it('renders the same English on the server and first client render', () => {
  const markup = renderToString(<Translate i18nKey="shared.loading" />);
  const { container } = render(<Translate i18nKey="shared.loading" />);
  expect(container.innerHTML).toBe(markup);
  expect(container.textContent).toBe('Loading…');
});

it('reorders the actual move sentence without moving team or card styles onto other words', () => {
  const original = i18n.getResource('en', 'translation', 'moves.ask.denied');
  try {
    i18n.addResource('en', 'translation', 'moves.ask.denied', '<denied>denied<deniedMark/></denied> <cards/> <action>from </action><target/> <action>to </action><asker/>');
    const players = [
      { playerId: 'a', displayName: '<b>Alice</b>', teamId: 1 },
      { playerId: 'b', displayName: 'asked Bob for', teamId: 2 },
    ];
    render(<MoveSummaryContent players={players as GamePlayer[]} message={{ type: 'ask', askerId: 'a', targetId: 'b', cardId: '9_h', success: false }} />);
    expect(screen.getByText('<b>Alice</b>')).toHaveClass('name-coral');
    expect(screen.getByText('asked Bob for')).toHaveClass('text-violet-700');
    expect(screen.getByText('9♥')).toHaveClass('text-red-600');
    expect(document.querySelector('b')).toBeNull();
    expect(document.body.textContent).toBe('denied 9♥ from asked Bob for to <b>Alice</b>');
  } finally {
    i18n.addResource('en', 'translation', 'moves.ask.denied', original);
  }
});

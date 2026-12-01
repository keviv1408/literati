'use client';

import { useLanguage } from '@/hooks/useLanguage';
import { t } from '@/lib/i18n';
import MoveSummaryContent from '@/components/MoveSummaryContent';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useMemo, useState } from 'react';
import TableVoiceControl from '@/components/TableVoiceControl';
import AgentHueIntroduction from '@/components/AgentHueIntroduction';
import Avatar from '@/components/Avatar';
import CircularGameTable from '@/components/CircularGameTable';
import DeclaredBooksTable from '@/components/DeclaredBooksTable';
import { TableScore } from '@/components/GameHeader';
import { CREATURE_NAMES } from '@/components/creatures/kind';
import TableCardTransfer from '@/components/creatures/TableCardTransfer';
import { VoiceProvider } from '@/contexts/VoiceContext';
import { useAudio } from '@/hooks/useAudio';
import { useLastMoveRibbon } from '@/hooks/useLastMoveRibbon';
import { useReactionBubble } from '@/hooks/useReactionBubble';
import { useAskResultAnimations } from '@/hooks/useAskResultAnimations';
import { applyStep, type Step, type TableState } from '@/lib/tutorial/engine';
import { PRACTICE_DEAL } from '@/lib/tutorial/quickTurn';
import { PLAYERS } from '@/lib/tutorial/script';
import { askPayloadFor, toGamePlayers } from '@/lib/tutorial/table';
import type { AskResultPayload, CardId } from '@/types/game';
import { AVATAR_IDS, getAvatarCreature } from '@/utils/avatar';
import styles from './page.module.css';

const PREVIEW_AVATARS = [...AVATAR_IDS, 'avatar-13', 'avatar-14', 'avatar-15', 'avatar-16'];

const DEAL: TableState = {
  ...PRACTICE_DEAL,
  turn: 'maya',
  hands: { ...PRACTICE_DEAL.hands, you: ['1_d', '8_c', '5_d', '12_s'], ana: ['2_d', '3_d', '11_c'] },
};

type Frame = { table: TableState; result: AskResultPayload };

function _name(id: string) {
  return PLAYERS.find(player => player.id === id)?.name;
}

function AnimalSelect({ label, player, avatar, disabled, onChange }: {
  label: string; player: string; avatar: string; disabled: boolean; onChange: (id: string) => void;
}) {
  return (
    <label className={styles.picker}>
      <span className={styles.portrait} aria-hidden="true"><Avatar avatarId={avatar} displayName={player} size="sm" /></span>
      <span className={styles.pickerLabel}>{t('preview.playerLabel', { label, player })}</span>
      <select aria-label={label} value={avatar} disabled={disabled} onChange={event => onChange(event.target.value)}>
        {PREVIEW_AVATARS.map(id => <option key={id} value={id}>{CREATURE_NAMES[getAvatarCreature(id, '')]}</option>)}
      </select>
    </label>
  );
}

export default function AvatarPreviewPage() {
  return <Suspense fallback={null}><AvatarPreview /></Suspense>;
}

function AvatarPreview() {
  useLanguage();
  const params = useSearchParams();
  const requestedAvatar = params.get('avatar');
  const from = params.get('view') ?? params.get('viewFrom');
  const viewer = PLAYERS.find(player => player.id === from)?.id ?? 'you';
  const adjacent = params.get('reach') === 'short';
  const tablePace = params.get('pace') === 'table';
  const requestedOpponent = params.get('opponent');
  const [selectedAvatar, setAsker] = useState<string | null>(null);
  const asker = selectedAvatar ?? (requestedAvatar && PREVIEW_AVATARS.includes(requestedAvatar) ? requestedAvatar : 'avatar-3');
  const [opponent, setOpponent] = useState(requestedOpponent && PREVIEW_AVATARS.includes(requestedOpponent) ? requestedOpponent : 'avatar-6');
  const [intro, setIntro] = useState<'preview' | 'unlock' | null>(null);
  const [round, setRound] = useState<{ frames: Frame[]; index: number }>({ frames: [], index: 0 });
  const active = round.frames[round.index]?.result ?? null;
  const frame = round.frames[Math.min(round.index, round.frames.length - 1)];
  const table = frame?.table ?? DEAL;
  const busy = Boolean(active);
  const finishAskAnimation = useCallback((result: AskResultPayload) => {
    setRound(current => current.frames[current.index]?.result === result
      ? { ...current, index: current.index + 1 } : current);
  }, []);
  const { tableAsk, cardFlight, clearAskAnimation, askDeniedCue, askSpeechBubble, reactionAsk } =
    useAskResultAnimations(frame?.result ?? null, {
      getPlayerDisplayName: _name, nextAskAnimation: active, finishAskAnimation,
    });
  const previewFlight = useMemo(() => cardFlight && asker === 'avatar-15' && !tablePace
    ? { ...cardFlight, durationMs: 2850 } : cardFlight, [cardFlight, asker, tablePace]);
  const players = toGamePlayers(table).map(player => ({
    ...player,
    avatarId: player.playerId === 'maya' ? asker : player.playerId === 'ana' ? opponent : player.avatarId,
  }));

  if (adjacent) {
    const raj = players.find(player => player.playerId === 'raj')!;
    const ana = players.find(player => player.playerId === 'ana')!;
    [raj.seatIndex, ana.seatIndex] = [ana.seatIndex, raj.seatIndex];
  }

  const speechBubble = useReactionBubble(reactionAsk, null, players) ?? askSpeechBubble;

  const { preload, playAskSuccess, playAskFail, muted } = useAudio();
  const message = useLastMoveRibbon({
    lastAsk: frame?.result ?? null, pendingAsk: active, reply: reactionAsk, players,
    onReply: success => success ? playAskSuccess() : playAskFail(),
  });

  function _play(cards: CardId[]) {
    preload();
    let before = DEAL;
    const frames: Frame[] = [];
    for (const card of cards) {
      const step: Step = { kind: 'ask', asker: 'maya', target: 'ana', card, text: '' };
      const result = askPayloadFor(step, before)!;
      result.voiceEventId = crypto.randomUUID();
      if (cards.length > 1) result.batchCardIds = cards;
      else if (result.success && getAvatarCreature(asker, '') === 'mango') {
        result.animation = { checkMs: 2000, replyMs: 1000, motionMs: 3200 };
      }
      before = applyStep(before, step, PLAYERS);
      frames.push({ result, table: before });
      if (!result.success) break;
    }
    setRound({ frames, index: 0 });
  }

  return (
    <VoiceProvider roomCode={null} bearerToken={null} isGuest canJoin={false}>
      <main className={styles.preview}>
        <header className={styles.header}>
          <Link className={styles.back} href={asker === 'avatar-16' ? '/avatar-preview/sir-stretchalot' : '/'}
            aria-label={t(asker === 'avatar-16' ? 'stretchalot.closeUp' : 'preview.back')}>←</Link>
          <h1>{t('preview.title')}</h1>
          <TableScore scores={table.scores} myTeamId={1} />
        </header>
        <div className={`game-table-space ${styles.table}`}>
          <CircularGameTable tableAsk={tableAsk} players={players} myPlayerId={viewer} playerCount={6}
            presentingAskerId={active?.askerId}
            pendingAskTargetId={active?.targetId}
            currentTurnPlayerId={table.turn} indicatorActive={false}>
            <DeclaredBooksTable declaredSuits={table.declared} playerCount={6} />
          </CircularGameTable>
          <TableCardTransfer denial={askDeniedCue} flight={previewFlight} onComplete={clearAskAnimation} />
        </div>
        <footer className={styles.controls}>
          <div className={styles.tools}>
            <div className={styles.pickers}>
              <AnimalSelect label={t('preview.asker')} player="Maya" avatar={asker} onChange={setAsker} disabled={busy} />
              <AnimalSelect label={t('preview.opponent')} player="Ana" avatar={opponent} onChange={setOpponent} disabled={busy} />
            </div>
            <div className={styles.actions} role="group" aria-label={t('preview.playAsk')}>
              <button type="button" disabled={busy} onClick={() => _play(['2_d'])}>{t('preview.success')}</button>
              <button type="button" disabled={busy} onClick={() => _play(['4_d'])}>{t('preview.denied')}</button>
              <button type="button" disabled={busy} onClick={() => _play(['2_d', '3_d'])}>{t('preview.twoYes')}</button>
              <button type="button" disabled={busy} onClick={() => _play(['2_d', '3_d', '4_d', '1_d', '5_d'])}>{t('preview.fiveMixed')}</button>
            </div>
          </div>
          {(asker === 'avatar-15' || opponent === 'avatar-15') && <div className={styles.introductions}>
            <button type="button" disabled={busy} onClick={() => setIntro('preview')}>{t('preview.greeting')}</button>
            <button type="button" disabled={busy} onClick={() => setIntro('unlock')}>{t('preview.unlockEntrance')}</button>
          </div>}
          <p role="status">
            {round.frames.length > 1 && t('preview.progress', { current: Math.min(round.index + 1, round.frames.length), total: round.frames.length })}
            {message ? <MoveSummaryContent message={message} players={players} /> : (busy ? '' : t('preview.chooseAsk'))}
          </p>
        </footer>
        <TableVoiceControl players={players} bubble={speechBubble} muted={muted} roomCode="preview"
          isBatch={tableAsk?.isBatch} move={frame?.result ?? null} latestAskId={frame?.result.voiceEventId} getDisplayName={_name}
          currentTurnId={table.turn} declarationActive={Boolean(intro)} />
        {intro && <AgentHueIntroduction mode={intro} onClose={() => setIntro(null)} />}
      </main>
    </VoiceProvider>
  );
}

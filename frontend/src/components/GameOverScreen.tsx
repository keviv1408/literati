'use client';

/**
 * GameOverScreen — Displayed when a game reaches `status: 'completed'`.
 *
 * Shows:
 *   • Winner announcement with team colour, trophy emoji, or tie indicator
 *   • Final score (Team 1 X — Team 2 Y) with per-team pill
 *   • Tie-break explanation when scores are 4–4 (winner determined by High ♦)
 *   • Full half-suit tally — all 8 half-suits organised by suit with the
 *     declaring team colour-coded (emerald = T1, violet = T2)
 *   • Per-player declaration stats table — attempts, successes, and failures
 *     for every player who made at least one declaration attempt
 *
 * Props:
 *   winner           — 1 | 2 | null (null = unexpected edge-case; treated as tie)
 *   tiebreakerWinner — 1 | 2 | null (non-null when 4-4 tie was broken by high_d)
 *   scores           — { team1: number; team2: number }
 *   declaredSuits    — array of DeclaredSuit from the final game state
 *   myTeamId         — local player's team (null until the team is known)
 *   players          — array of GamePlayer from the final game state (for stats table)
 *   variant          — card-removal variant label string (optional, for display)
 *   roomCode         — room code string (optional, shown as subtitle)
 */

import { t } from '@/lib/i18n';
import React from 'react';
import type { DeclaredSuit, GamePlayer, GameSummaryPlayer, HalfSuitId } from '@/types/game';
import { halfSuitLabel, SUIT_SYMBOLS, TIEBREAKER_HALF_SUIT } from '@/types/game';

// ── Canonical half-suit order ─────────────────────────────────────────────────
//
// Displayed in a 4-column grid: Low Spades | High Spades | Low Hearts | High Hearts
// … etc.  We group by suit so the visual pairs (Low/High) are adjacent.

const SUITS: Array<{ id: 's' | 'h' | 'd' | 'c'; labelKey: string }> = [
  { id: 's', labelKey: 'results.spades' },
  { id: 'h', labelKey: 'results.hearts' },
  { id: 'd', labelKey: 'results.diamonds' },
  { id: 'c', labelKey: 'results.clubs' },
];


// ── Helper ────────────────────────────────────────────────────────────────────

function _getTierLabel(halfSuitId: HalfSuitId): string {
  return halfSuitId.startsWith('low_') ? t('results.low') : t('results.high');
}

function _formatPercent(numerator: number, denominator: number): string {
  if (denominator <= 0) return '-';
  return `${Math.round((numerator / denominator) * 100)}%`;
}

function _formatMoveTime(ms: number | null): string {
  if (ms == null || ms < 0) return '-';
  const seconds = Math.round(ms / 100) / 10;
  return t('results.seconds', { seconds });
}

function _formatMostTargetedOpponent(
  summary: GameSummaryPlayer,
  playerNameById: Map<string, string>,
): string {
  if (!summary.mostTargetedOpponentId || summary.mostTargetedOpponentAskCount <= 0) {
    return '-';
  }
  const opponentName = playerNameById.get(summary.mostTargetedOpponentId) ?? summary.mostTargetedOpponentId;
  return t('results.targetedOpponent', { opponent: opponentName, count: summary.mostTargetedOpponentAskCount });
}

// ── Sub-components ────────────────────────────────────────────────────────────

interface TeamBadgeProps {
  teamId: 1 | 2;
  size?: 'sm' | 'xs';
}

function TeamBadge({ teamId, size = 'sm' }: TeamBadgeProps) {
  const base = size === 'xs' ? 'px-1.5 py-0.5 text-xs' : 'px-2.5 py-1 text-sm';
  const colour =
    teamId === 1
      ? 'bg-emerald-900/60 border-emerald-600/60 text-emerald-300'
      : 'bg-violet-900/60 border-violet-600/60 text-violet-300';
  return (
    <span
      className={`inline-block rounded-full font-semibold border ${base} ${colour}`}
      aria-label={t('results.team', { team: teamId })}
    >
      {t('results.teamAbbreviation', { team: teamId })}
    </span>
  );
}

// ── Main component ────────────────────────────────────────────────────────────

/** Per-player declaration statistics derived from declaredSuits + players. */
export interface PlayerDeclarationStats {
  playerId: string;
  displayName: string;
  teamId: 1 | 2;
  /** Total number of declaration attempts (correct + incorrect). */
  attempts: number;
  /** Number of declarations that were correct (scoring for own team). */
  successes: number;
  /** Number of declarations that were incorrect (scoring for opposing team). */
  failures: number;
}

export interface GameOverScreenProps {
  children?: React.ReactNode;
  matchDurationMs?: number | null;
  winner: 1 | 2 | null;
  tiebreakerWinner: 1 | 2 | null;
  scores: { team1: number; team2: number };
  declaredSuits: DeclaredSuit[];
  /** The local team may still be unknown at game end. */
  myTeamId?: 1 | 2 | null;
  /** Optional exact local-player id for row highlighting. */
  myPlayerId?: string | null;
  /**
   * Full player roster from the final game state.  When provided, a per-player
   * declaration stats table (attempts / successes / failures) is rendered below
   * the half-suit tally.  When omitted the table is hidden.
   */
  players?: GamePlayer[];
  /** Optional post-game summary rows fetched from the backend stats API. */
  playerSummaries?: GameSummaryPlayer[];
  /** Optional MVP player id computed by the backend summary endpoint. */
  mvpPlayerId?: string | null;
  /** Optional: card-removal variant label e.g. "Remove 7s (Classic)" */
  variant?: string;
  /** Optional: room code for subtitle display */
  roomCode?: string;
  /** Optional: test id override */
  testId?: string;
}

/**
 * Derive per-player declaration statistics from the declared suits array.
 *
 * For each player:
 *   attempts  = number of half-suits where `declaredBy === player.playerId`
 *   successes = those declarations where the winning team (DeclaredSuit.teamId)
 *               matches the player's own team  → correct declaration
 *   failures  = attempts − successes            → incorrect declaration
 *
 * Only players who made at least one attempt appear in the returned array.
 * Results are sorted: Team 1 first, then Team 2, each sub-sorted by successes
 * descending so top contributors appear first.
 */
export function computePlayerStats(
  declaredSuits: DeclaredSuit[],
  players: GamePlayer[],
): PlayerDeclarationStats[] {
  // Build playerId → GamePlayer lookup
  const playerMap = new Map<string, GamePlayer>();
  for (const p of players) {
    playerMap.set(p.playerId, p);
  }

  // Accumulate raw counts
  const statsMap = new Map<
    string,
    { displayName: string; teamId: 1 | 2; attempts: number; successes: number }
  >();

  for (const ds of declaredSuits) {
    const { declaredBy, teamId: winningTeamId } = ds;
    const player = playerMap.get(declaredBy);
    if (!player) continue;

    const isSuccess = player.teamId === winningTeamId;

    const existing = statsMap.get(declaredBy);
    if (existing) {
      existing.attempts++;
      if (isSuccess) existing.successes++;
    } else {
      statsMap.set(declaredBy, {
        displayName: player.displayName,
        teamId: player.teamId,
        attempts: 1,
        successes: isSuccess ? 1 : 0,
      });
    }
  }

  // Convert to array and add failures
  const result: PlayerDeclarationStats[] = [];
  for (const [playerId, s] of statsMap) {
    result.push({
      playerId,
      displayName: s.displayName,
      teamId: s.teamId,
      attempts: s.attempts,
      successes: s.successes,
      failures: s.attempts - s.successes,
    });
  }

  // Sort: T1 before T2; within team sort by successes desc, then attempts desc
  result.sort((a, b) => {
    if (a.teamId !== b.teamId) return a.teamId - b.teamId;
    if (b.successes !== a.successes) return b.successes - a.successes;
    return b.attempts - a.attempts;
  });

  return result;
}

export default function GameOverScreen({
  children,
  matchDurationMs,
  winner,
  tiebreakerWinner,
  scores,
  declaredSuits,
  myTeamId,
  myPlayerId,
  players,
  playerSummaries,
  mvpPlayerId,
  variant,
  roomCode,
  testId = 'game-over-screen',
}: GameOverScreenProps) {
  // Build a fast lookup: halfSuitId → teamId
  const declaredMap = React.useMemo(() => {
    const m = new Map<HalfSuitId, 1 | 2>();
    for (const ds of declaredSuits) {
      m.set(ds.halfSuitId, ds.teamId);
    }
    return m;
  }, [declaredSuits]);

  // Per-player declaration stats (only computed when players prop is provided)
  const playerStats = React.useMemo(
    () => (players && players.length > 0 ? computePlayerStats(declaredSuits, players) : []),
    [declaredSuits, players],
  );

  const sortedPlayerSummaries = React.useMemo(() => {
    if (!playerSummaries || playerSummaries.length === 0) return [];
    // Names follow the seats, so they change with them.
    const seen = new Map(players?.map(player => [player.playerId, player.displayName]));
    return playerSummaries.map(summary => ({ ...summary, displayName: seen.get(summary.playerId) ?? summary.displayName })).sort((a, b) => {
      if (a.teamId !== b.teamId) return a.teamId - b.teamId;
      const left = a.askSuccesses * b.askAttempts;
      const right = b.askSuccesses * a.askAttempts;
      if (left !== right) return right - left;
      if (b.cardsWonFromOpponents !== a.cardsWonFromOpponents) {
        return b.cardsWonFromOpponents - a.cardsWonFromOpponents;
      }
      return b.askAttempts - a.askAttempts;
    });
  }, [playerSummaries, players]);

  const mvpSummary = React.useMemo(
    () => sortedPlayerSummaries.find((summary) => summary.playerId === mvpPlayerId) ?? null,
    [mvpPlayerId, sortedPlayerSummaries],
  );

  const playerNameById = React.useMemo(() => {
    const result = new Map<string, string>();
    if (players) {
      for (const player of players) {
        result.set(player.playerId, player.displayName);
      }
    }
    for (const summary of sortedPlayerSummaries) {
      if (summary.displayName) {
        result.set(summary.playerId, summary.displayName);
      }
    }
    return result;
  }, [sortedPlayerSummaries, players]);

  const seconds = matchDurationMs == null ? null : Math.floor(matchDurationMs / 1000);
  const tiedAtFour = scores.team1 === 4 && scores.team2 === 4;
  const winningTeam = tiedAtFour ? tiebreakerWinner ?? winner ?? declaredMap.get(TIEBREAKER_HALF_SUIT) ?? null : winner;
  const onHighDiamonds = tiedAtFour && winningTeam !== null;
  const myTeamWon = myTeamId === winningTeam && winningTeam !== null;
  const emoji = winningTeam === null ? '🤝' : myTeamId == null || myTeamWon ? '🏆' : '😔';
  const teamResult = winningTeam && (
    <span data-testid={onHighDiamonds ? 'tiebreak-reason' : undefined}>
      {t(onHighDiamonds ? 'results.winnerTiebreaker' : 'results.winner', { team: winningTeam })}
    </span>
  );

  return (
    <div
      className="flex flex-col items-center gap-6 w-full max-w-4xl mx-auto"
      data-testid={testId}
      role="main"
      aria-label={t('results.gameOver')}
    >
      {/* ── Hero: winner announcement ──────────────────────────────────────── */}
      <section
        className="text-center w-full"
        data-testid="game-over-hero"
        aria-label={t('results.result')}
      >
        <div className="text-3xl mb-2" aria-hidden="true">{emoji}</div>
        <h1 className="text-3xl font-bold text-white" data-testid={winningTeam ? 'result-winner' : 'result-tie'}>
          {!winningTeam ? t('results.tie')
            : myTeamId == null ? teamResult
            : <>{t(myTeamWon ? 'results.youWon' : 'results.youLost')}{myTeamWon && <span aria-hidden="true"> 🎉</span>}</>}
        </h1>
        {winningTeam && myTeamId != null && <p className="mt-1 text-base text-slate-200">{teamResult}</p>}
      </section>

      {seconds != null && (
        <dl className="flex w-full max-w-xl flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-2xl border border-gold/70 bg-felt-panel px-5 py-3 text-paper">
          <dt className="flex items-center gap-2 text-sm font-semibold">
            <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" className="text-gold">
              <circle cx="12" cy="13" r="8" /><path d="M12 8v5l3 2M10 2h4m-2 0v3" />
            </svg>
            {t('results.matchDurationLabel')}
          </dt>
          <dd className="text-2xl font-bold tabular-nums text-gold">
            <time dateTime={`PT${seconds}S`}>{t('results.matchDuration', { minutes: Math.floor(seconds / 60), seconds: seconds % 60 })}</time>
          </dd>
        </dl>
      )}

      {/* ── Final score ────────────────────────────────────────────────────── */}
      <section
        className="flex items-center justify-center gap-6"
        data-testid="final-score"
        aria-label={t('results.finalScore')}
      >
        <div className="flex flex-col items-center gap-1">
          <span className="text-xs uppercase tracking-widest text-slate-400">{t('results.team1')}</span>
          <span
            className={`text-4xl font-extrabold tabular-nums ${winningTeam === 1 ? 'text-rose-300' : 'text-slate-300'}`}
            data-testid="score-team1"
          >
            {scores.team1}
          </span>
        </div>

        <span className="text-2xl font-light text-slate-500">—</span>

        <div className="flex flex-col items-center gap-1">
          <span className="text-xs uppercase tracking-widest text-slate-400">{t('results.team2')}</span>
          <span
            className={`text-4xl font-extrabold tabular-nums ${winningTeam === 2 ? 'text-violet-300' : 'text-slate-300'}`}
            data-testid="score-team2"
          >
            {scores.team2}
          </span>
        </div>
      </section>

      {children}

      {/* ── Half-suit tally ────────────────────────────────────────────────── */}
      <section
        className="w-full max-w-xl"
        data-testid="half-suit-tally"
        aria-label={t('results.tallyAria')}
      >
        <h2 className="text-xs font-semibold uppercase tracking-widest text-slate-500 text-center mb-3">
          {t('results.tally')}
        </h2>

        {/* Grid: 4 suits × 2 tiers (Low / High) */}
        <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
          {SUITS.map(({ id: suitId, labelKey }) => {
            const suitLabel = t(labelKey);
            const sym = SUIT_SYMBOLS[suitId];
            const isRed = suitId === 'h' || suitId === 'd';
            const symbolClass = isRed ? 'text-red-400' : 'text-slate-300';

            return (
              <div
                key={suitId}
                className="rounded-lg bg-slate-800/50 border border-slate-700/40 overflow-hidden"
                data-testid={`tally-suit-${suitId}`}
              >
                {/* Suit header */}
                <div className="flex items-center gap-2 px-3 py-1.5 bg-slate-700/30 border-b border-slate-700/40">
                  <span className={`text-base font-bold ${symbolClass}`} aria-hidden="true">{sym}</span>
                  <span className="text-xs font-semibold text-slate-300 uppercase tracking-wide">{suitLabel}</span>
                </div>

                {/* Low and High rows */}
                {(['low', 'high'] as const).map((tier) => {
                  const halfSuitId: HalfSuitId = `${tier}_${suitId}`;
                  const teamId = declaredMap.get(halfSuitId);
                  const isUndeclared = teamId === undefined;
                  const isTiebreakerSuit = halfSuitId === TIEBREAKER_HALF_SUIT;

                  return (
                    <div
                      key={halfSuitId}
                      className={[
                        'flex items-center justify-between px-3 py-2',
                        !isUndeclared && teamId === 1 ? 'bg-emerald-950/30' : '',
                        !isUndeclared && teamId === 2 ? 'bg-violet-950/30' : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      data-testid={`tally-row-${halfSuitId}`}
                      aria-label={t(isUndeclared ? 'results.undeclaredSuit' : 'results.declaredSuit', { halfSuit: halfSuitLabel(halfSuitId), team: teamId })}
                    >
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs text-slate-400">{_getTierLabel(halfSuitId)}</span>
                        {isTiebreakerSuit && (
                          <span
                            className="text-xs text-amber-400 font-semibold"
                            title={t('results.tiebreaker')}
                            data-testid="tiebreak-suit-marker"
                          >
                            ★
                          </span>
                        )}
                      </div>

                      {isUndeclared ? (
                        <span
                          className="text-xs text-slate-600 italic"
                          data-testid={`tally-undeclared-${halfSuitId}`}
                        >
                          —
                        </span>
                      ) : (
                        <TeamBadge teamId={teamId!} size="xs" />
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      </section>

      {/* ── Match MVP ─────────────────────────────────────────────────────── */}
      {mvpSummary && (
        <section
          className="w-full max-w-xl rounded-2xl border border-amber-500/30 bg-amber-950/20 px-5 py-4 text-center"
          data-testid="match-mvp-card"
          aria-label={t('results.mvp')}
        >
          <p className="text-xs font-semibold uppercase tracking-[0.25em] text-amber-300/80 mb-2">
            {t('results.mvp')}
          </p>
          <div className="flex items-center justify-center gap-2 mb-2">
            <span className="text-2xl" aria-hidden="true">🏅</span>
            <span className="text-lg font-semibold text-white" data-testid={`match-mvp-name-${mvpSummary.playerId}`}>
              {mvpSummary.displayName ?? t('results.unknownPlayer')}
            </span>
            <TeamBadge teamId={mvpSummary.teamId} size="xs" />
          </div>
          <p className="text-sm text-amber-100/80">
            {t('results.mvpSummary', { percent: _formatPercent(mvpSummary.askSuccesses, mvpSummary.askAttempts), count: mvpSummary.cardsWonFromOpponents })}
          </p>
        </section>
      )}

      {/* ── Per-player declaration stats ───────────────────────────────────── */}
      {playerStats.length > 0 && (
        <section
          className="w-full"
          data-testid="player-stats-table"
          aria-label={t('results.declarationStatsAria')}
        >
          <h2 className="text-xs font-semibold uppercase tracking-widest text-slate-500 text-center mb-3">
            {t('results.declarationStats')}
          </h2>

          <div className="w-full rounded-xl overflow-hidden border border-slate-700/40">
            {/* Table header */}
            <div
              className="grid grid-cols-[1fr_auto_auto_auto_auto] gap-x-3 px-3 py-2 bg-slate-700/30 border-b border-slate-700/40"
              aria-hidden="true"
            >
              <span className="text-xs font-semibold text-slate-400 uppercase tracking-wide">{t('results.player')}</span>
              <span className="text-xs font-semibold text-slate-400 uppercase tracking-wide text-center w-8">{t('results.attemptsShort')}</span>
              <span className="text-xs font-semibold text-emerald-400/80 uppercase tracking-wide text-center w-8">✓</span>
              <span className="text-xs font-semibold text-red-400/80 uppercase tracking-wide text-center w-8">✗</span>
              <span className="text-xs font-semibold text-slate-400 uppercase tracking-wide text-center w-8">{t('results.teamShort')}</span>
            </div>

            {/* Player rows */}
            {playerStats.map((stat, idx) => {
              const isEven = idx % 2 === 0;
              const isMe = myPlayerId
                ? stat.playerId === myPlayerId
                : stat.teamId === myTeamId;
              const teamColour =
                stat.teamId === 1
                  ? 'text-emerald-300'
                  : 'text-violet-300';

              return (
                <div
                  key={stat.playerId}
                  className={[
                    'grid grid-cols-[1fr_auto_auto_auto_auto] gap-x-3 px-3 py-2 items-center',
                    isEven ? 'bg-slate-800/30' : 'bg-slate-800/10',
                    isMe ? 'ring-1 ring-inset ring-emerald-700/40' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  data-testid={`player-stats-row-${stat.playerId}`}
                  aria-label={t('results.declarationRow', { player: stat.displayName, attempts: t('results.attempts', { count: stat.attempts }), successes: t('results.successes', { count: stat.successes }), failures: t('results.failures', { count: stat.failures }) })}
                >
                  {/* Name + team badge */}
                  <div className="flex items-center gap-2 min-w-0">
                    <TeamBadge teamId={stat.teamId} size="xs" />
                    <span
                      className={`text-sm font-medium truncate ${isMe ? 'text-white' : teamColour}`}
                      data-testid={`stats-player-name-${stat.playerId}`}
                    >
                      {stat.displayName}
                      {isMe && (
                        <span className="ml-1 text-xs text-emerald-400 font-normal">{t('results.you')}</span>
                      )}
                    </span>
                  </div>

                  {/* Attempts */}
                  <span
                    className="text-sm tabular-nums text-slate-300 text-center w-8"
                    data-testid={`stats-attempts-${stat.playerId}`}
                    aria-label={t('results.attempts', { count: stat.attempts })}
                  >
                    {stat.attempts}
                  </span>

                  {/* Successes */}
                  <span
                    className={`text-sm tabular-nums font-semibold text-center w-8 ${stat.successes > 0 ? 'text-emerald-400' : 'text-slate-600'}`}
                    data-testid={`stats-successes-${stat.playerId}`}
                    aria-label={t('results.successes', { count: stat.successes })}
                  >
                    {stat.successes}
                  </span>

                  {/* Failures */}
                  <span
                    className={`text-sm tabular-nums font-semibold text-center w-8 ${stat.failures > 0 ? 'text-red-400' : 'text-slate-600'}`}
                    data-testid={`stats-failures-${stat.playerId}`}
                    aria-label={t('results.failures', { count: stat.failures })}
                  >
                    {stat.failures}
                  </span>

                  {/* Team number */}
                  <span
                    className={`text-xs tabular-nums text-center w-8 ${teamColour}`}
                    aria-hidden="true"
                  >
                    {t('results.teamAbbreviation', { team: stat.teamId })}
                  </span>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* ── Per-player ask stats ──────────────────────────────────────────── */}
      {sortedPlayerSummaries.length > 0 && (
        <section
          className="w-full"
          data-testid="ask-stats-table"
          aria-label={t('results.askStatsAria')}
        >
          <h2 className="text-xs font-semibold uppercase tracking-widest text-slate-500 text-center mb-3">
            {t('results.askStats')}
          </h2>

          <div className="w-full rounded-xl overflow-x-auto border border-slate-700/40">
            <div className="min-w-[860px]">
              <div
                className="grid grid-cols-[minmax(180px,1.2fr)_72px_92px_92px_96px_88px_minmax(140px,1fr)] gap-x-3 px-3 py-2 bg-slate-700/30 border-b border-slate-700/40"
                aria-hidden="true"
              >
                <span className="text-xs font-semibold text-slate-400 uppercase tracking-wide">{t('results.player')}</span>
                <span className="text-xs font-semibold text-slate-400 uppercase tracking-wide text-center">{t('results.asks')}</span>
                <span className="text-xs font-semibold text-emerald-400/80 uppercase tracking-wide text-center">{t('results.successPercent')}</span>
                <span className="text-xs font-semibold text-amber-300/80 uppercase tracking-wide text-center">{t('results.repeatPercent')}</span>
                <span className="text-xs font-semibold text-slate-400 uppercase tracking-wide text-center">{t('results.cardsWon')}</span>
                <span className="text-xs font-semibold text-slate-400 uppercase tracking-wide text-center">{t('results.avgTime')}</span>
                <span className="text-xs font-semibold text-slate-400 uppercase tracking-wide">{t('results.mostTargeted')}</span>
              </div>

              {sortedPlayerSummaries.map((summary, idx) => {
                const isEven = idx % 2 === 0;
                const isMe = myPlayerId
                  ? summary.playerId === myPlayerId
                  : summary.teamId === myTeamId;
                const teamColour = summary.teamId === 1 ? 'text-emerald-300' : 'text-violet-300';
                const successPct = _formatPercent(summary.askSuccesses, summary.askAttempts);
                const repeatPct = _formatPercent(summary.repeatedAskAttempts, summary.askAttempts);
                const avgMoveTime = _formatMoveTime(summary.averageMoveTimeMs);
                const mostTargetedLabel = _formatMostTargetedOpponent(summary, playerNameById);

                return (
                  <div
                    key={summary.playerId}
                    className={[
                      'grid grid-cols-[minmax(180px,1.2fr)_72px_92px_92px_96px_88px_minmax(140px,1fr)] gap-x-3 px-3 py-2 items-center',
                      isEven ? 'bg-slate-800/30' : 'bg-slate-800/10',
                      isMe ? 'ring-1 ring-inset ring-emerald-700/40' : '',
                    ].filter(Boolean).join(' ')}
                    data-testid={`ask-stats-row-${summary.playerId}`}
                    aria-label={t('results.askRow', { player: summary.displayName ?? t('results.unknownPlayer'), asks: t('results.askCount', { count: summary.askAttempts }), successPercent: successPct, repeatPercent: repeatPct, cards: t('results.cardCount', { count: summary.cardsWonFromOpponents }), time: avgMoveTime, opponent: mostTargetedLabel })}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <TeamBadge teamId={summary.teamId} size="xs" />
                      <span
                        className={`text-sm font-medium truncate ${isMe ? 'text-white' : teamColour}`}
                        data-testid={`ask-stats-player-name-${summary.playerId}`}
                      >
                        {summary.displayName ?? t('results.unknownPlayer')}
                        {isMe && (
                          <span className="ml-1 text-xs text-emerald-400 font-normal">{t('results.you')}</span>
                        )}
                      </span>
                    </div>

                    <span
                      className="text-sm tabular-nums text-slate-300 text-center"
                      data-testid={`ask-stats-attempts-${summary.playerId}`}
                    >
                      {summary.askAttempts}
                    </span>

                    <span
                      className={`text-sm tabular-nums font-semibold text-center ${summary.askSuccesses > 0 ? 'text-emerald-400' : 'text-slate-500'}`}
                      data-testid={`ask-stats-success-rate-${summary.playerId}`}
                    >
                      {successPct}
                    </span>

                    <span
                      className={`text-sm tabular-nums font-semibold text-center ${summary.repeatedAskAttempts > 0 ? 'text-amber-300' : 'text-slate-500'}`}
                      data-testid={`ask-stats-repeat-rate-${summary.playerId}`}
                    >
                      {repeatPct}
                    </span>

                    <span
                      className="text-sm tabular-nums text-slate-300 text-center"
                      data-testid={`ask-stats-cards-won-${summary.playerId}`}
                    >
                      {summary.cardsWonFromOpponents}
                    </span>

                    <span
                      className="text-sm tabular-nums text-slate-300 text-center"
                      data-testid={`ask-stats-avg-time-${summary.playerId}`}
                    >
                      {avgMoveTime}
                    </span>

                    <span
                      className="text-sm text-slate-300 truncate"
                      data-testid={`ask-stats-most-targeted-${summary.playerId}`}
                      title={mostTargetedLabel}
                    >
                      {mostTargetedLabel}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </section>
      )}

      {/* ── Room / variant subtitle ────────────────────────────────────────── */}
      {(roomCode || variant) && (
        <p className="text-slate-600 text-xs font-mono" data-testid="game-over-subtitle">
          {[roomCode, variant].filter(Boolean).join(' · ')}
        </p>
      )}
    </div>
  );
}

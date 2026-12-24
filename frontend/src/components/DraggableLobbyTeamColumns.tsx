"use client";

import Translate from '@/components/Translate';
import { t } from '@/lib/i18n';
import React, { useState } from "react";
import { createPortal } from "react-dom";
import {
  DndContext,
  type DragEndEvent,
  DragOverlay,
  type CollisionDetection,
  pointerWithin,
  MouseSensor,
  TouchSensor,
  useSensor,
  useSensors,
  useDroppable,
  useDraggable,
} from "@dnd-kit/core";
import { CSS } from "@dnd-kit/utilities";

import StoryPortraitArt from '@/components/StoryPortraitArt';
import { getAvatarCreature } from '@/utils/avatar';
import { BotBadge } from "@/components/BotBadge";
import { BlockedTag } from "@/components/safety/SafetyActions";
import SeatMenu from "@/components/safety/SeatMenu";
import { useSafety } from "@/contexts/SafetyContext";
import { getTeamForSeat, splitSeatsByTeam } from "@/types/lobby";
import type { LobbyPlayer } from "@/types/lobby";
import type { Team } from "@/types/room";
import { TEAM_STYLES } from "@/lib/teamTheme";

const _dropTargets: CollisionDetection = args => {
  const hits = pointerWithin(args);
  const opponent = hits.find(hit => String(hit.id).startsWith("swap-"));
  return opponent ? [opponent] : hits;
};

export interface DraggableLobbyTeamColumnsProps {
  avatarReplay?: number;
  playerCount: 6 | 8;
  seats: Array<LobbyPlayer | null>;
  isHost: boolean;
  roomCode?: string;
  readOnly?: boolean;
  onReassign?: (playerId: string, toTeam: Team, swapWithId?: string) => void;
  className?: string;
}

// ── Draggable player card ──────────────────────────────────────────────────────

interface DraggablePlayerCardProps {
  avatarReplay?: number;
  seatIndex: number;
  player: LobbyPlayer | null;
  isDragEnabled: boolean;
  /**
   * The effective team for this seat (1 or 2).
   * Used to colour-code the current-user card with team-specific tokens.
   * Defaults to the seat's natural team (derived from seatIndex) when omitted.
   */
  team?: Team;
  swapTarget?: boolean;
  picked?: boolean;
  onActivate?: () => void;
  /** Used in DragOverlay (no dragging, just visual). */
  isOverlay?: boolean;
}

const DraggablePlayerCard: React.FC<DraggablePlayerCardProps> = ({
  avatarReplay = 0,
  seatIndex,
  player,
  isDragEnabled,
  team,
  isOverlay = false,
  swapTarget = false,
  picked = false,
  onActivate,
}) => {
  const { attributes, listeners, setNodeRef, transform, isDragging } =
    useDraggable({
      id: isOverlay ? "drag-preview" : player?.playerId ?? `seat-${seatIndex}`,
      data: { team },
      disabled: !player || !isDragEnabled || isOverlay,
    });

  const drop = useDroppable({
    id: `swap-${isOverlay ? "preview" : seatIndex}`,
    data: { team, swapWithId: player?.playerId },
    disabled: !swapTarget,
  });

  const style =
    transform && !isOverlay
      ? { transform: CSS.Translate.toString(transform) }
      : undefined;

  const isOccupied = player !== null;
  const isBlocked = useSafety().blocked.has(player?.playerId ?? '');
  // Resolve effective team for colour tokens: use prop, fall back to natural seat assignment.
  const effectiveTeam: Team = team ?? getTeamForSeat(seatIndex);
  const teamStyle = TEAM_STYLES[effectiveTeam];

  const cardClasses = [
    // Layout
    "flex flex-col items-center justify-center gap-1.5",
    "min-h-[4.5rem] px-3 py-3 rounded-xl",
    // Drag affordance
    isDragEnabled && isOccupied
      ? "touch-manipulation [-webkit-touch-callout:none] cursor-grab active:cursor-grabbing focus-visible:outline-2 focus-visible:outline-sage"
      : "cursor-default",
    isDragging ? "opacity-40" : "",
    drop.isOver || picked ? "ring-2 ring-sage" : "",
    isOverlay ? "shadow-2xl rotate-2 opacity-95 scale-105" : "",
    // Occupied vs empty — current user gets team-coloured highlight
    isOccupied
      ? player?.isCurrentUser
        ? `border ${teamStyle.playerBorder} ${teamStyle.playerBg}`
        : "border border-sage/30 bg-felt-inset"
      : "border border-dashed border-sage/25 bg-felt-inset/60 animate-seat-shimmer",
    "select-none transition-opacity duration-150",
  ]
    .filter(Boolean)
    .join(" ");

  const seatLabel = isOccupied
    ? t('lobby.playerLabel', { name: player.displayName, context: [player.isHost && 'host', player.isCurrentUser && 'you', player.isBot && 'bot', player.isReconnecting && 'reconnecting'].filter(Boolean).join('_') || undefined })
    : t('lobby.waitingSeat', { seat: seatIndex + 1 });
  const ariaLabel = isBlocked ? `${seatLabel}, ${t('safety.block.tag')}` : seatLabel;

  return (
    <div
      ref={node => { setNodeRef(node); drop.setNodeRef(node); }}
      style={style}
      aria-label={ariaLabel}
      className={cardClasses}
      {...(isDragEnabled && isOccupied && !isOverlay
        ? { ...listeners, ...attributes }
        : {})}
      onKeyDown={event => {
        if (onActivate && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          if (!event.repeat) onActivate();
        }
      }}
      onClick={event => { if (event.detail === 0) onActivate?.(); }}
      aria-describedby={isDragEnabled ? "team-move-help" : undefined}
      aria-pressed={isDragEnabled && picked ? true : undefined}
      role={isDragEnabled && isOccupied && !isOverlay ? "button" : "listitem"}
    >
      {isOccupied ? (
        <>
          {/* Avatar with optional host crown */}
          <div className={`relative size-20 max-w-full sm:size-24${player.isReconnecting ? ' opacity-40' : ''}`}>
            <LobbySeatPortrait player={player} replay={avatarReplay} />
            {player.isHost && (
              <span
                className="absolute -top-1 -right-1 text-[0.7rem] leading-none"
                aria-hidden="true"
                title={t('lobby.roomHost')}
              >
                👑
              </span>
            )}
          </div>

          {/* Name or BotBadge */}
          {player.isBot ? (
            <BotBadge
              displayName={player.displayName}
              size="xs"
              showName={true}
              className="max-w-full"
            />
          ) : (
            <span
              className={[
                "text-xs font-medium truncate max-w-[6rem] text-center",
                player.isCurrentUser ? teamStyle.playerText : "text-paper",
              ].join(" ")}
              title={player.displayName}
            >
              {player.displayName}
            </span>
          )}

          {isBlocked && <BlockedTag />}

          {/* "You" pill — coloured with team palette */}
          {player.isCurrentUser && (
            <span
              className={[
                "text-[0.6rem] font-semibold uppercase tracking-wider",
                teamStyle.youPillBg,
                teamStyle.youPillText,
                "px-1.5 py-0.5 rounded-full leading-none",
              ].join(" ")}
              aria-hidden="true"
            >
              {t('lobby.you')}
            </span>
          )}

          {player.isReconnecting && (
            <span className="text-xs text-paper-muted" aria-hidden="true">{t('lobby.reconnecting')}</span>
          )}

          {isDragEnabled && (
            <span
              className="text-[0.55rem] text-paper-muted mt-0.5"
              aria-hidden="true"
            >
              {t('lobby.dragToReassign')}
            </span>
          )}
        </>
      ) : (
        <>
          <span
            className="text-xl text-paper-muted animate-seat-breathe"
            aria-hidden="true"
            style={{ animationDelay: `${seatIndex * 300}ms` }}
          >
            ⌛
          </span>
          <span className="text-xs text-paper-muted font-medium">{t('lobby.waiting')}</span>
        </>
      )}
    </div>
  );
};

function LobbySeatPortrait({ player, replay }: { player: LobbyPlayer; replay: number }) {
  const [previous, setPrevious] = useState({ id: player.avatarId, changed: false });
  const [mountedReplay] = useState(replay);
  if (previous.id !== player.avatarId) setPrevious({ id: player.avatarId, changed: true });
  return <div className="size-full" role="img" aria-label={t('shared.avatarFor', { name: player.displayName })}>
    <StoryPortraitArt key={`${player.avatarId}-${replay}`} creature={getAvatarCreature(player.avatarId, player.displayName)}
      take={previous.changed || replay > mountedReplay ? 'preview' : undefined} />
  </div>;
}

// ── Droppable team column ──────────────────────────────────────────────────────

interface DroppableTeamColumnProps {
  avatarReplay: number;
  team: 1 | 2;
  entries: Array<{ seatIndex: number; player: LobbyPlayer | null }>;
  seatsPerTeam: number;
  isHost: boolean;
  roomCode?: string;
  readOnly: boolean;
  full: boolean;
  keyboardSource: string | null;
  onActivate: (player: LobbyPlayer) => void;
}

const DroppableTeamColumn: React.FC<DroppableTeamColumnProps> = ({
  avatarReplay,
  team,
  entries,
  seatsPerTeam,
  isHost,
  roomCode,
  readOnly,
  full,
  keyboardSource,
  onActivate,
}) => {
  const { setNodeRef, isOver, active } = useDroppable({
    id: `team-${team}`,
    data: { team },
  });

  const style = TEAM_STYLES[team];
  const occupied = entries.filter((e) => e.player !== null).length;

  const isTarget = isOver && active?.data.current?.team !== team;

  return (
    <section
      ref={setNodeRef}
      aria-label={style.aria}
      className={[
        "flex flex-col gap-3 flex-1 min-w-0",
        "rounded-xl p-2 transition-colors duration-150",
        isTarget
          ? `${style.dropActiveBg} ring-2 ring-inset ring-offset-0 ${style.dropActiveBorder}`
          : "ring-0",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      {/* Column header */}
      <div
        className={[
          "flex items-center justify-between",
          "px-3 py-2 rounded-xl",
          "border",
          style.headerBorder,
          style.headerBg,
        ].join(" ")}
      >
        <div className="flex items-center gap-2">
          <span
            className={["w-2 h-2 rounded-full flex-shrink-0", style.dot].join(
              " ",
            )}
            aria-hidden="true"
          />
          <h3
            className={[
              "text-sm font-semibold uppercase tracking-widest",
              style.headerText,
            ].join(" ")}
          >
            {style.label}
          </h3>
        </div>
        <span
          className={["text-xs tabular-nums font-mono", style.countText].join(
            " ",
          )}
          aria-label={t('lobby.seatsFilled', { filled: occupied, total: seatsPerTeam })}
        >
          {occupied}/{seatsPerTeam}
        </span>
      </div>

      {/* Player cards */}
      <ol
        className="flex flex-col gap-2 list-none m-0 p-0"
        aria-label={t('lobby.teamSeats', { team: style.label })}
      >
        {entries.map(({ seatIndex, player }) => {
          const present = !readOnly && player && !player.isReconnecting ? player : null;
          const movable = present && (isHost || (!full && present.isCurrentUser)) ? present : null;
          return (
            <li key={player?.playerId ?? seatIndex} className={player ? "relative list-none animate-player-join" : "list-none"}>
              <DraggablePlayerCard
                avatarReplay={player?.isCurrentUser ? avatarReplay : 0}
                seatIndex={seatIndex}
                player={player}
                isDragEnabled={!!movable}
                swapTarget={full && isHost && !!present && !!active && active.data.current?.team !== team}
                picked={!!player && keyboardSource === player.playerId}
                onActivate={movable ? () => onActivate(movable) : undefined}
                team={team}
              />
              {player?.playerId && !player.isCurrentUser && !player.isBot && active?.id !== player.playerId && (
                <SeatMenu playerId={player.playerId} name={player.displayName} roomCode={roomCode} />
              )}
            </li>
          );
        })}
      </ol>

      {/* Drop cue when dragging over */}
      {isTarget && (
        <div
          className={[
            "text-xs text-center py-1.5 rounded-lg border border-dashed",
            style.headerBorder,
            style.headerText,
            "opacity-70",
          ].join(" ")}
          aria-hidden="true"
        >
          {occupied === seatsPerTeam ? t('lobby.teamFull', { team: style.label }) : t('lobby.dropJoinTeam', { team: style.label })}
        </div>
      )}
    </section>
  );
};

// ── Main component ────────────────────────────────────────────────────────────

const DraggableLobbyTeamColumns: React.FC<DraggableLobbyTeamColumnsProps> = ({
  avatarReplay = 0,
  playerCount,
  seats,
  isHost,
  roomCode,
  readOnly = false,
  onReassign,
  className = "",
}) => {
  const [keyboardSource, setKeyboardSource] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 8 } }),
    // A swipe that starts on a player must scroll the page, so a finger has to rest first.
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 5 } }),
  );
  const normalizedSeats = Array.from({ length: playerCount }, (_, i) => seats[i] ?? null);
  const { team1, team2 } = splitSeatsByTeam(normalizedSeats);
  const activeSeatPlayer = seats.find(player => player?.playerId === activeId);
  const seatsPerTeam = playerCount / 2;

  const full = normalizedSeats.every(Boolean);
  const picked = seats.find(seat => keyboardSource && seat?.playerId === keyboardSource);
  function _move(player: LobbyPlayer | null | undefined, team: Team, swapWithId?: string) {
    if (readOnly || !player?.playerId || (!isHost && !player.isCurrentUser)) return;
    if ((team !== 1 && team !== 2) || team === getTeamForSeat(player.seatIndex)) return;
    const destination = team === 1 ? team1 : team2;
    if (full && isHost && swapWithId && destination.some(seat => seat.player?.playerId === swapWithId)) {
      onReassign?.(player.playerId, team, swapWithId);
    } else if (!swapWithId && destination.some(seat => !seat.player)) {
      onReassign?.(player.playerId, team);
    }
  }

  function _drop({ active, over }: DragEndEvent) {
    setActiveId(null);
    const target = over?.data.current;
    if (target) _move(seats.find(seat => seat?.playerId === active.id), target.team, target.swapWithId);
  }

  function _activate(player: LobbyPlayer) {
    const team = getTeamForSeat(player.seatIndex);
    if (!full) {
      _move(player, team === 1 ? 2 : 1);
    } else if (picked && getTeamForSeat(picked.seatIndex) !== team) {
      _move(picked, team, player.playerId);
      setKeyboardSource(null);
    } else {
      setKeyboardSource(picked === player ? null : player.playerId ?? null);
    }
  }

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={_dropTargets}
      onDragStart={({ active }) => { setKeyboardSource(null); setActiveId(String(active.id)); }}
      onDragCancel={() => setActiveId(null)}
      onDragEnd={_drop}
    >
      <div
        className={["flex flex-row gap-3", className].filter(Boolean).join(" ")}
        aria-label={t('lobby.lobbyTeams')}
        onKeyDown={event => { if (event.key === "Escape") setKeyboardSource(null); }}
      >
        <DroppableTeamColumn
          avatarReplay={avatarReplay}
          team={1}
          entries={team1}
          seatsPerTeam={seatsPerTeam}
          isHost={isHost}
          readOnly={readOnly}
          roomCode={roomCode}
          full={full}
          keyboardSource={full && isHost ? keyboardSource : null}
          onActivate={_activate}
        />
        <DroppableTeamColumn
          avatarReplay={avatarReplay}
          team={2}
          entries={team2}
          seatsPerTeam={seatsPerTeam}
          isHost={isHost}
          readOnly={readOnly}
          roomCode={roomCode}
          full={full}
          keyboardSource={full && isHost ? keyboardSource : null}
          onActivate={_activate}
        />
      </div>

      {/* In the body: inside the animated panel the copy would float away from the finger. */}
      {createPortal(
        <DragOverlay dropAnimation={null}>
          {activeSeatPlayer ? (
            <DraggablePlayerCard
              seatIndex={activeSeatPlayer.seatIndex}
              player={activeSeatPlayer}
              isDragEnabled={false}
              isOverlay
            />
          ) : null}
        </DragOverlay>,
        document.body,
      )}

      {!readOnly && (isHost || seats.some(player => player?.isCurrentUser)) && (
        <p id="team-move-help" aria-live="polite" className="mt-2 text-center text-[0.65rem] text-paper-muted">
          <Translate
            i18nKey={full
              ? isHost ? picked ? 'lobby.moveHelp.chooseOpponent' : 'lobby.moveHelp.swapPlayers' : 'lobby.moveHelp.teamsFull'
              : isHost ? 'lobby.moveHelp.movePlayers' : 'lobby.moveHelp.moveSelf'}
            values={{ name: picked?.displayName }}
            components={{ keyboard: <span className="sr-only" /> }}
          />
        </p>
      )}
    </DndContext>
  );
};

export default DraggableLobbyTeamColumns;

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { ActiveRestriction, Case, Person, Report } from '@/lib/moderationApi';
import { BUTTON, NOTICE, PANEL } from './styles';
import {
  ACTIONS, CONFLICT_HELP, CONFLICT_UNSURE, CONFLICTS, describeDone, describeLogEntry, describePlayer, describeRestriction, formatTime,
  KINDS, LINE_OUTCOMES, LINE_STATES, OTHER_CONFLICT, REASONS, TEXT,
} from './texts';
import { fill, Quote, Typed } from './Typed';
import { ask, closeCase, readCase, type Notice, type Task } from './visit';

interface ModerationCaseProps {
  person: Person;
  details: Case | null;
  failure: 'gone' | 'failed' | null;
  notice: Notice | null;
  /** Every part of the action in the notice confirmed. */
  isConfirmed: boolean;
  isAsking: boolean;
  token: string | undefined;
}

export default function ModerationCase({ person, details, failure, notice, isConfirmed, isAsking, token }: ModerationCaseProps) {
  const heading = useRef<HTMLHeadingElement>(null);
  const clip = useClip();
  const { isGuest, name } = details ?? person;

  useEffect(() => heading.current?.focus(), []);
  useLayoutEffect(() => {
    // The button that opened the question can be gone when the question closes.
    if (!isAsking && document.activeElement === document.body) heading.current?.focus();
  }, [isAsking]);

  function _ask(task: Task) {
    clip.stop();
    ask(task);
  }

  return (
    <div className="space-y-6">
      <button type="button" className={BUTTON} onClick={closeCase}>{TEXT.back}</button>
      <header>
        <h2 ref={heading} tabIndex={-1} className="font-serif text-2xl outline-none"><Typed>{name}</Typed></h2>
        <p className="mt-1">{details ? describePlayer(details) : isGuest ? TEXT.guest : TEXT.account}</p>
        <p className="mt-1 text-xs text-paper-muted wrap-anywhere">{fill(TEXT.playerId, { id: person.playerId })}</p>
      </header>
      {notice && <NoticeBox notice={notice} isConfirmed={isConfirmed} name={person.name} />}
      {failure && (
        <div className={`${NOTICE} space-y-3`}>
          <p role="alert">{failure === 'gone' ? TEXT.caseGone : details ? TEXT.caseStale : TEXT.caseFailed}</p>
          {failure === 'failed' && <button type="button" className={BUTTON} onClick={() => void readCase(token)}>{TEXT.tryAgain}</button>}
        </div>
      )}
      {details ? <CaseDetails details={details} clip={clip} onAsk={_ask} /> : !failure && <p role="status">{TEXT.loading}</p>}
    </div>
  );
}

function NoticeBox({ notice, isConfirmed, name }: { notice: Notice; isConfirmed: boolean; name: string }) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => box.current?.focus(), [notice]);
  return (
    <div ref={box} role={notice.kind === 'saved' ? 'status' : 'alert'} tabIndex={-1} className={NOTICE}>
      {notice.kind === 'saved'
        ? <>{fill(TEXT.saved, { name: <Typed>{name}</Typed>, what: describeDone(notice.task.action, notice.days) })}{!isConfirmed && ` ${TEXT.savedInPart}`}</>
        : <>{CONFLICTS[notice.code ?? ''] ?? OTHER_CONFLICT} {notice.mayBeSaved ? CONFLICT_UNSURE : CONFLICT_HELP}</>}
    </div>
  );
}

interface Clip {
  playing: string | null;
  failed: string | null;
  toggle: (url: string) => void;
  stop: () => void;
}

/** One clip at a time. Nothing is loaded before a press. */
function useClip(): Clip {
  const audio = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  function _silence() {
    audio.current?.pause();
    audio.current = null;
  }
  useEffect(() => _silence, []);

  function stop() {
    _silence();
    setPlaying(null);
    setFailed(null);
  }

  function toggle(url: string) {
    const wasPlaying = playing === url;
    stop();
    if (wasPlaying) return;
    const next = new Audio(url);
    const _fail = () => {
      if (audio.current !== next) return;
      stop();
      setFailed(url);
    };
    next.onended = () => { if (audio.current === next) stop(); };
    next.onerror = _fail;
    audio.current = next;
    setPlaying(url);
    next.play().catch(_fail);
  }

  return { playing, failed, toggle, stop };
}

interface PartProps { details: Case; clip: Clip; onAsk: (task: Task) => void }

function CaseDetails(props: PartProps) {
  const { details, onAsk } = props;
  const { reports, names, lines, restrictions, log, isGuest, ageGroup, name } = details;
  const open = reports.filter(report => report.status === 'open');
  const closed = reports.filter(report => report.status !== 'open');
  const id = useId();
  return (
    <>
      <Section title={TEXT.openReports}>
        {open.length === 0 ? <p>{TEXT.noOpenReports}</p> : open.map(report => <ReportCard key={report.id} report={report} {...props} />)}
      </Section>
      <Section title={TEXT.actions}>
        <div className="flex flex-wrap gap-2">
          {(['voice_off', 'lines_off', 'suspend'] as const).map(action => (
            <button key={action} type="button" className={BUTTON} onClick={() => onAsk({ action })}>{ACTIONS[action]}</button>
          ))}
          {open.length > 0 && <button type="button" className={BUTTON} onClick={() => onAsk({ action: 'dismiss' })}>{ACTIONS.dismiss}</button>}
          {!isGuest && ageGroup && (
            <button type="button" className={BUTTON} onClick={() => onAsk({ action: 'clear_age' })}>{ACTIONS.clear_age}</button>
          )}
        </div>
      </Section>
      <Section title={TEXT.names}>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <p className="min-w-0">{fill(TEXT.nameNow, { name: <Typed id={`${id}-name`}>{name}</Typed> })}</p>
          <button id={`${id}-remove`} type="button" className={BUTTON} aria-labelledby={`${id}-remove ${id}-name`}
            onClick={() => onAsk({ action: 'remove_name', name })}>{ACTIONS.remove_name}</button>
        </div>
        {names.length > 0 && (
          <Fold title={fill(TEXT.usedNames, { count: names.length })}>
            <ul className="space-y-1 text-sm">
              {names.map(used => (
                <li key={`${used.roomCode} ${used.name}`}><Typed>{used.name}</Typed>, {fill(TEXT.room, { code: used.roomCode })}, <Time at={used.lastSeenAt} /></li>
              ))}
            </ul>
          </Fold>
        )}
      </Section>
      <Section title={TEXT.lines}>
        {lines.length === 0 ? <p>{TEXT.noLines}</p> : (
          <ul className="space-y-4">
            {lines.map(line => (
              <li key={line.lineId}>
                <Line {...props} line={line} isRemoved={line.state === 'removed'} />
                <p className="mt-1 text-sm text-paper-muted">{LINE_STATES[line.state]}, {LINE_OUTCOMES[line.outcome]}</p>
              </li>
            ))}
          </ul>
        )}
      </Section>
      <Section title={TEXT.restrictions}>
        {restrictions.length === 0 ? <p>{TEXT.noRestrictions}</p> : (
          <ul className="space-y-3">
            {restrictions.map(restriction => <RestrictionRow key={restriction.id} restriction={restriction} onAsk={onAsk} />)}
          </ul>
        )}
      </Section>
      <Section title={TEXT.log}>
        {log.length === 0 ? <p>{TEXT.noLog}</p> : (
          <ul className="space-y-3">
            {log.map(entry => (
              <li key={entry.logId}>
                <p className="font-semibold">{describeLogEntry(entry)}</p>
                <p className="text-sm text-paper-muted">
                  {fill(TEXT.byModerator, {
                    time: <Time at={entry.createdAt} />, name: entry.moderator === null ? TEXT.deletedModerator : <Typed>{entry.moderator}</Typed>,
                  })}
                </p>
                <NoteText>{entry.note}</NoteText>
              </li>
            ))}
          </ul>
        )}
        {closed.length > 0 && (
          <Fold title={fill(TEXT.closedReports, { count: closed.length })}>
            {closed.map(report => <ReportCard key={report.id} report={report} {...props} />)}
          </Fold>
        )}
      </Section>
    </>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className={`${PANEL} space-y-3`}>
      <h3 id={id} className="text-lg font-semibold">{title}</h3>
      {children}
    </section>
  );
}

function Fold({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <details>
      <summary className="flex min-h-11 cursor-pointer items-center text-gold underline underline-offset-4">{title}</summary>
      <div className="space-y-3">{children}</div>
    </details>
  );
}

function NoteText({ children }: { children: string }) {
  return <div className="text-sm"><p>{TEXT.note}</p><Quote>{children}</Quote></div>;
}

function Time({ at }: { at: string }) {
  return <time dateTime={at}>{formatTime(at)}</time>;
}

function ReportCard({ report, ...props }: PartProps & { report: Report }) {
  const id = useId();
  const { name, line, voice } = report.evidence;
  const isRemoved = !!line && props.details.lines.some(saved => saved.lineId === line.lineId && saved.state === 'removed');
  return (
    <article aria-labelledby={id} className="space-y-2 rounded-lg bg-felt-inset p-3">
      <h4 id={id} className="font-semibold text-copper">{KINDS[report.kind]}: {REASONS[report.reason]}</h4>
      <p className="text-sm text-paper-muted">
        <Time at={report.createdAt} />. {report.roomCode === null ? TEXT.fromProfile : fill(TEXT.room, { code: report.roomCode })}.
        {report.closedAt !== null && <> {report.status === 'dismissed' ? TEXT.wasDismissed : TEXT.wasActioned} <Time at={report.closedAt} />.</>}
      </p>
      {line && <Line {...props} line={line} isRemoved={isRemoved} />}
      {line && isRemoved && <p className="text-sm text-paper-muted">{LINE_STATES.removed}</p>}
      {voice && voice.length > 0 && (
        <div className="text-sm">
          <p>{TEXT.inCall}</p>
          <ul className="list-disc ps-5">
            {voice.map((stay, index) => (
              <li key={index}>
                {stay.name === null ? TEXT.unknownPlayer : <Typed>{stay.name}</Typed>}{stay.isReporter && ` (${TEXT.reporter})`}: <Time at={stay.joinedAt} />
                {stay.leftAt === null ? TEXT.endUnknown : <> {TEXT.to} <Time at={stay.leftAt} /></>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {report.note !== null && <NoteText>{report.note}</NoteText>}
      <p className="text-sm">{fill(TEXT.nameThen, { name: <Typed>{name}</Typed> })}</p>
      <p className="text-sm">
        {report.reporter === null ? TEXT.reporterDeleted : <>
          {fill(TEXT.reportedBy, { name: <Typed>{report.reporter.name}</Typed> })} ({report.reporter.isGuest ? TEXT.guest : TEXT.account})
        </>}
      </p>
    </article>
  );
}

function Line({ line, isRemoved, clip, onAsk }: PartProps & {
  line: { lineId: string; text: string; audioUrl: string | null }; isRemoved: boolean;
}) {
  const id = useId();
  const { audioUrl } = line;
  const isPlaying = audioUrl !== null && clip.playing === audioUrl;
  return (
    <div className="space-y-2">
      <Quote id={`${id}-text`}>{line.text}</Quote>
      {!isRemoved && (
        <div className="flex flex-wrap gap-2">
          {audioUrl !== null && (
            <button id={`${id}-play`} type="button" className={BUTTON} aria-labelledby={`${id}-play ${id}-text`} onClick={() => clip.toggle(audioUrl)}>
              {isPlaying ? TEXT.stop : TEXT.play}
            </button>
          )}
          <button id={`${id}-remove`} type="button" className={BUTTON} aria-labelledby={`${id}-remove ${id}-text`}
            onClick={() => onAsk({ action: 'remove_line', line: { lineId: line.lineId, text: line.text } })}>{ACTIONS.remove_line}</button>
        </div>
      )}
      {audioUrl !== null && clip.failed === audioUrl && <p role="alert" className="text-sm">{TEXT.clipFailed}</p>}
    </div>
  );
}

function RestrictionRow({ restriction, onAsk }: { restriction: ActiveRestriction; onAsk: PartProps['onAsk'] }) {
  const id = useId();
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <div className="min-w-0">
        <p id={`${id}-what`} className="font-semibold">
          {restriction.kind === 'name' ? fill(TEXT.removedName, { name: <Typed>{restriction.name ?? restriction.nameKey ?? ''}</Typed> })
            : describeRestriction(restriction)}
        </p>
        <p className="text-sm text-paper-muted">{fill(TEXT.since, { time: <Time at={restriction.createdAt} /> })}</p>
      </div>
      <button id={`${id}-lift`} type="button" className={BUTTON} aria-labelledby={`${id}-lift ${id}-what`}
        onClick={() => onAsk({ action: 'lift', restriction })}>{ACTIONS.lift}</button>
    </li>
  );
}

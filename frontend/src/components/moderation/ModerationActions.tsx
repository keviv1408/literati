import { useEffect, useId, useLayoutEffect, useRef, type FormEvent, type ReactNode } from 'react';
import Link from 'next/link';
import ModalDialog from '@/components/safety/ModalDialog';
import type { Action, ActiveRestriction, Case, Days, Report } from '@/lib/moderationApi';
import { BUTTON, NOTICE, PANEL } from './styles';
import {
  ACTIONS, countReports, describeDays, describeLength, describeOthers, describePlayer, describeRestriction, EFFECTS, formatTime, KINDS,
  LIFT_EFFECTS, REASONS, REMOVE_NAME_EFFECT, STEPS, TEXT,
} from './texts';
import { fill, Quote, Typed } from './Typed';
import { changeDraft, closeDraft, readCaseForDraft, retry, sendDraft, setNote, type Draft, type Task, type Unconfirmed } from './visit';

const _NOTE_LENGTH = 500;
const _LENGTHS: Days[] = [1, 7, 30, null];
const _MAKES: Partial<Record<Action, ActiveRestriction['kind']>> = { voice_off: 'voice', lines_off: 'lines', suspend: 'suspended', remove_name: 'name' };

export function SignedOutNotice() {
  return <div role="alert" className={NOTICE}><SignedOut /></div>;
}

function SignedOut() {
  return (
    <>
      <p>{TEXT.signedOut}</p>
      <Link href="/" target="_blank" className="inline-flex min-h-11 items-center text-gold underline underline-offset-4">{TEXT.signIn}</Link>
      <p>{TEXT.signInAfter}</p>
    </>
  );
}

/** Takes the focus when it is news, because the end of a long dialog can be out of sight. */
function Problem({ isNews = true, children }: { isNews?: boolean; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { if (isNews) box.current?.focus(); }, [isNews]);
  return <div ref={box} role="alert" tabIndex={-1} className={NOTICE}>{children}</div>;
}

interface ActionDialogProps {
  draft: Draft;
  details: Case;
  note: string;
  isSending: boolean;
  isSignedOut: boolean;
  token: string | undefined;
}

export function ActionDialog({ draft, details, note, isSending, isSignedOut, token }: ActionDialogProps) {
  const id = useId();
  const { task, days, failure, needsCase } = draft;
  const isTimed = task.action === 'voice_off' || task.action === 'lines_off' || task.action === 'suspend';
  const open = task.action === 'lift' ? [] : details.reports.filter(report => report.status === 'open');
  const ticked = open.filter(report => draft.reportIds.includes(report.id));
  const isComplete = note.trim() !== '' && (!isTimed || days !== undefined) && (task.action !== 'dismiss' || ticked.length > 0);
  const added = details.restrictions.filter(({ id: restrictionId, kind }) => kind === _MAKES[task.action] && !draft.knownRestrictions.includes(restrictionId));

  function _submit(event: FormEvent) {
    event.preventDefault();
    if (needsCase) void readCaseForDraft(token);
    else if (isComplete) void sendDraft(token);
  }

  function _tick(report: Report) {
    changeDraft({ reportIds: open.filter(other => (other === report) !== ticked.includes(other)).map(other => other.id) });
  }

  return (
    <ModalDialog labelledBy={`${id}-title`} describedBy={`${id}-effect`} onClose={closeDraft}>
      <div className="flex items-start justify-between gap-3">
        <h2 id={`${id}-title`} className="min-w-0 pt-2 text-xl font-bold leading-snug">
          {ACTIONS[task.action]}: <Typed>{details.name}</Typed>
        </h2>
        <button type="button" onClick={closeDraft} aria-disabled={isSending} className={`${BUTTON} shrink-0 aria-disabled:opacity-60`}>{TEXT.cancel}</button>
      </div>
      <p className="text-sm text-paper-muted">{describePlayer(details)}</p>
      <div id={`${id}-effect`} className="space-y-2 leading-relaxed wrap-anywhere"><Effect task={task} days={days} details={details} /></div>
      <form onSubmit={_submit} noValidate className="space-y-4">
        {isTimed && (
          <Group legend={TEXT.howLong}>
            <div className="grid grid-cols-2 gap-x-3">
              {_LENGTHS.map(length => (
                <Choice key={String(length)}>
                  <input type="radio" name={`${id}-days`} checked={days === length} disabled={isSending} onChange={() => changeDraft({ days: length })}
                    className="size-5 shrink-0 accent-gold" />
                  <span>{length === null ? TEXT.untilLifted : describeDays(length)}</span>
                </Choice>
              ))}
            </div>
          </Group>
        )}
        {open.length > 0 && (
          <Group legend={TEXT.whichReports}>
            {open.map(report => (
              <Choice key={report.id}>
                <input type="checkbox" checked={ticked.includes(report)} disabled={isSending} onChange={() => _tick(report)}
                  className="size-5 shrink-0 accent-gold" />
                <span className="min-w-0">{KINDS[report.kind]}: {REASONS[report.reason]}, {formatTime(report.createdAt)}</span>
              </Choice>
            ))}
          </Group>
        )}
        <div>
          <label htmlFor={`${id}-note`} className="mb-1.5 block font-semibold">{TEXT.noteLabel}</label>
          <textarea id={`${id}-note`} rows={3} required dir="auto" maxLength={_NOTE_LENGTH} value={note} readOnly={isSending}
            onChange={event => setNote(event.target.value)}
            className="w-full rounded-xl border border-sage bg-felt-inset px-3 py-2 text-base text-paper focus:outline-none focus:ring-2 focus:ring-sage" />
        </div>
        {isSignedOut ? <Problem><SignedOut /></Problem> : (failure || needsCase || added.length > 0) && !isSending && (
          <Problem isNews={draft.answers > 0}>
            {failure && <p>{TEXT[failure]}</p>}
            {needsCase && <p className="not-first:mt-2">{TEXT.needsCase}</p>}
            {added.length > 0 && (
              <p className="not-first:mt-2 text-base font-bold text-red-300">{fill(TEXT.isNew, { what: added.map(describeRestriction).join(', ') })}</p>
            )}
          </Problem>
        )}
        <p className="text-sm">
          {task.action === 'lift' ? TEXT.liftClosesNothing : open.length === 0 ? TEXT.noReportsToClose : `This closes ${countReports(ticked.length)}.`}
        </p>
        {/* Not disabled while it sends: that would drop the keyboard focus. */}
        <button type="submit" disabled={!isComplete && !needsCase} aria-disabled={isSending}
          className="min-h-11 w-full rounded-xl bg-copper px-4 py-2 font-semibold text-felt enabled:hover:bg-copper-hover disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:opacity-60">
          {isSending ? (needsCase ? TEXT.loading : TEXT.sending) : needsCase ? TEXT.loadCase
            : task.action === 'dismiss' ? `${ACTIONS.dismiss} ${countReports(ticked.length)}`
            : added.length > 0 ? `${ACTIONS[task.action]} again` : ACTIONS[task.action]}
        </button>
      </form>
    </ModalDialog>
  );
}

/** In plain words: what happens, to whom and for how long. */
function Effect({ task, days, details }: { task: Task; days: Days | undefined; details: Case }) {
  const { isGuest, ageGroup, restrictions } = details;
  const name = <Typed>{details.name}</Typed>;
  const lifted = task.action === 'lift' ? task.restriction : null;
  const isRule = task.action === 'voice_off' || task.action === 'lines_off' || task.action === 'suspend';
  const isAboutUse = task.action === 'voice_off' || task.action === 'lines_off' || lifted?.kind === 'voice' || lifted?.kind === 'lines';
  const others = lifted
    ? restrictions.filter(other => other.kind === lifted.kind && other.nameKey === lifted.nameKey && other.id !== lifted.id).length : 0;
  // What holds with or without this action.
  const anyway = [
    isAboutUse && restrictions.some(({ kind }) => kind === 'suspended') && TEXT.isSuspended,
    isAboutUse && ageGroup === '13_to_17' && TEXT.isTeen,
    lifted?.kind === 'name' && ageGroup === '13_to_17' && TEXT.isTeenName,
    (isRule || lifted) && ageGroup === 'under_13' && TEXT.isUnder13,
    (isRule || lifted) && ageGroup === null && !isGuest && TEXT.isUnanswered,
  ].filter(sentence => typeof sentence === 'string');
  return (
    <>
      {task.action === 'remove_name' && <p className="font-semibold">“<Typed>{task.name}</Typed>”</p>}
      {task.action === 'remove_line' && <Quote>{task.line.text}</Quote>}
      {lifted && (
        <p className="font-semibold">
          {lifted.kind === 'name' ? fill(TEXT.removedName, { name: <Typed>{lifted.name ?? lifted.nameKey ?? ''}</Typed> }) : describeRestriction(lifted)}
        </p>
      )}
      {task.action === 'lift' ? (others > 0 ? <p>{describeOthers(others)}</p>
        : anyway.length === 0 && <p>{fill(LIFT_EFFECTS[task.restriction.kind], { name })}{isAboutUse && isGuest && ` ${TEXT.guestAge}`}</p>)
        : <p>{task.action === 'remove_name' ? fill(REMOVE_NAME_EFFECT[isGuest ? 'guest' : 'account'], { name })
          : fill(EFFECTS[task.action], { name, length: describeLength(days) })}</p>}
      {isRule && <p className="text-sm">{TEXT.told}</p>}
      {anyway.map(sentence => <p key={sentence}>{fill(sentence, { name })}</p>)}
      {isRule && isGuest && <p className="text-sm">{fill(TEXT.isGuest, { name })}</p>}
    </>
  );
}

function Group({ legend, children }: { legend: string; children: ReactNode }) {
  return <fieldset><legend className="mb-1 font-semibold">{legend}</legend>{children}</fieldset>;
}

function Choice({ children }: { children: ReactNode }) {
  return <label className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-lg px-1 text-sm hover:bg-felt-hover">{children}</label>;
}

/** Stays until every part confirmed, also when the player has left the queue. */
export function UnconfirmedSteps({ entries, token, onDone }: { entries: Unconfirmed[]; token: string | undefined; onDone: () => void }) {
  const id = useId();
  const count = useRef(entries.length);
  useLayoutEffect(() => {
    // The pressed button left with its entry.
    if (entries.length < count.current && document.activeElement === document.body) onDone();
    count.current = entries.length;
  }, [entries.length, onDone]);

  if (entries.length === 0) return null;
  return (
    <section aria-labelledby={id} className={`${PANEL} space-y-3 border-copper/70`}>
      <h2 id={id} className="text-lg font-semibold">{TEXT.unconfirmed}</h2>
      <p className="text-sm">{TEXT.unconfirmedHelp}</p>
      <ul className="space-y-3">
        {entries.map(({ logId, action, person, steps, isRetrying, outcome }) => (
          <li key={logId} className="space-y-2">
            <p id={`${id}-${logId}`}>{ACTIONS[action]}, <Typed>{person.name}</Typed>: {steps.map(step => STEPS[step]).join(', ')}</p>
            {outcome && <p role="alert" className="text-sm">{outcome === 'still' ? TEXT.retryStill : TEXT.retryFailed}</p>}
            <button type="button" className={`${BUTTON} aria-disabled:opacity-60`} aria-disabled={isRetrying} aria-describedby={`${id}-${logId}`}
              onClick={() => void retry(token, logId)}>{isRetrying ? TEXT.retrying : TEXT.retry}</button>
          </li>
        ))}
      </ul>
    </section>
  );
}

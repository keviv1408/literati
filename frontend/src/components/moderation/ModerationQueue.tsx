import { useId, useRef, useState, type FormEvent, type ReactNode, type Ref } from 'react';
import type { Person, Queue } from '@/lib/moderationApi';
import { BUTTON, NOTICE, PANEL } from './styles';
import { countFound, countReports, countWaiting, formatAgo, formatTime, KINDS, REASONS, TEXT } from './texts';
import { fill, Typed } from './Typed';
import { readQueue, search } from './visit';

type OnOpen = (person: Person, opener: HTMLElement) => void;

interface ModerationQueueProps {
  queue: Queue;
  readAt: number;
  isStale: boolean;
  token: string | undefined;
  headingRef: Ref<HTMLHeadingElement>;
  onOpen: OnOpen;
}

export default function ModerationQueue({ queue: { alerts, players }, readAt, isStale, token, headingRef, onOpen }: ModerationQueueProps) {
  const id = useId();
  const [isLoading, setIsLoading] = useState(false);

  async function _refresh() {
    if (isLoading) return;
    setIsLoading(true);
    await readQueue(token);
    setIsLoading(false);
  }

  return (
    <div className="space-y-6">
      {!alerts.configured && <p className={NOTICE}>{TEXT.alertsOff}</p>}
      {alerts.lastError !== null && <p className={NOTICE}>{fill(TEXT.alertFailed, { error: <Typed>{alerts.lastError}</Typed> })}</p>}
      <section aria-labelledby={id}>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <h2 ref={headingRef} id={id} tabIndex={-1} className="text-xl font-semibold outline-none">{countWaiting(players.length)}</h2>
          <button type="button" className={`${BUTTON} aria-disabled:opacity-60`} aria-disabled={isLoading} onClick={() => void _refresh()}>{TEXT.refresh}</button>
        </div>
        <p role="status" className="mt-1 text-sm text-paper-muted">
          {isLoading ? TEXT.loadingQueue : !isStale && fill(TEXT.loadedAt, { time: formatTime(readAt) })}
        </p>
        {isStale && <p role="alert" className={`${NOTICE} mt-3`}>{fill(TEXT.queueStale, { time: formatTime(readAt) })}</p>}
        <ul className="mt-3 space-y-3">
          {players.map(({ reports, ...person }) => (
            <PlayerRow key={person.playerId} person={person} onOpen={onOpen}>
              <p className="text-sm text-paper-muted">
                {countReports(reports.length)}{reports.length > 0 && `, oldest ${formatAgo(reports[0].createdAt, readAt)}`}
              </p>
              <ul className="mt-1 text-sm">
                {reports.map(report => <li key={report.id}>{KINDS[report.kind]}: {REASONS[report.reason]}</li>)}
              </ul>
            </PlayerRow>
          ))}
        </ul>
      </section>
      <PlayerSearch token={token} onOpen={onOpen} />
    </div>
  );
}

function PlayerRow({ person, onOpen, children }: { person: Person; onOpen: OnOpen; children: ReactNode }) {
  return (
    <li className={`${PANEL} relative has-[button:focus-visible]:outline-2 has-[button:focus-visible]:outline-gold hover:bg-felt-hover`}>
      <h3 className="min-h-8">
        {/* The whole row opens the case. */}
        <button type="button" onClick={event => onOpen(person, event.currentTarget)}
          className="max-w-full text-start text-lg font-semibold text-gold outline-none after:absolute after:inset-0">
          <Typed>{person.name}</Typed>
        </button>{' '}
        <span className="text-sm text-paper-muted">({person.isGuest ? TEXT.guest : TEXT.account})</span>
      </h3>
      {children}
    </li>
  );
}

function PlayerSearch({ token, onOpen }: { token: string | undefined; onOpen: OnOpen }) {
  const id = useId();
  const [text, setText] = useState('');
  const [result, setResult] = useState<{ found: Person[] | null } | 'searching' | null>(null);
  const searches = useRef(0);
  const found = result === null || result === 'searching' ? null : result.found;

  async function _search(event: FormEvent) {
    event.preventDefault();
    if (!text.trim()) return;
    const newest = ++searches.current;
    setResult('searching');
    const answer = { found: await search(token, text.trim()) };
    if (newest === searches.current) setResult(answer);
  }

  return (
    <section aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} className="text-xl font-semibold">{TEXT.searchTitle}</h2>
      <form onSubmit={_search} className="mt-2">
        <label htmlFor={`${id}-text`} className="mb-1.5 block text-sm">{TEXT.searchLabel}</label>
        <div className="flex flex-wrap gap-2">
          <input id={`${id}-text`} type="text" dir="auto" value={text} onChange={event => setText(event.target.value)} enterKeyHint="search"
            autoCapitalize="none" autoComplete="off" autoCorrect="off" spellCheck={false}
            className="min-h-11 min-w-0 flex-1 basis-48 rounded-lg border border-sage bg-felt-inset px-3 text-base text-paper" />
          <button type="submit" className={BUTTON}>{TEXT.search}</button>
        </div>
      </form>
      <p role="status" className="mt-2 text-sm text-paper-muted">{result === 'searching' ? TEXT.searching : found && countFound(found.length)}</p>
      {result && result !== 'searching' && !found && <p role="alert" className={`${NOTICE} mt-3`}>{TEXT.searchFailed}</p>}
      <ul className="mt-3 space-y-3">
        {found?.map(person => (
          <PlayerRow key={person.playerId} person={person} onOpen={onOpen}>
            <p className="text-xs text-paper-muted wrap-anywhere">{fill(TEXT.playerId, { id: person.playerId })}</p>
          </PlayerRow>
        ))}
      </ul>
    </section>
  );
}

'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useSafety } from '@/contexts/SafetyContext';
import { t } from '@/lib/i18n';
import type { SafetyPeopleLists } from '@/lib/safetyApi';
import { SafetyActions } from './SafetyActions';

type Person = { playerId: string; name: string; roomCode?: string };
const _NONE: SafetyPeopleLists = { recent: [], blocked: [] };

/** Recent and blocked people. The blocked list shows the name this player knew the person by. */
export default function SafetyPeople() {
  const { blocked, loadPeople } = useSafety();
  const [people, setPeople] = useState<SafetyPeopleLists | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(() => {
    loadPeople().then(lists => { setPeople(lists ?? _NONE); setFailed(false); }, () => setFailed(true));
  }, [loadPeople]);
  useEffect(load, [load]);

  const failure = failed && (
    <div className="mb-6 space-y-3">
      <p role="alert">{t('safety.page.failed')}</p>
      <button type="button" onClick={() => { setFailed(false); load(); }}
        className="min-h-11 rounded-lg border border-sage px-4 font-semibold hover:bg-felt-hover">{t('safety.page.retry')}</button>
    </div>
  );
  if (!people) return failure || <p role="status">{t('shared.loading')}</p>;

  const known = new Map<string, Person>();
  for (const person of [...people.blocked, ...people.recent]) {
    // The name from the blocked list, with the room only the recent list has.
    known.set(person.playerId, { ...person, ...known.get(person.playerId) });
  }
  return (
    <>
      {failure}
      <PeopleSection title={t('safety.page.recent')} help={t('safety.page.recentHelp')} empty={t('safety.page.noRecent')}
        people={people.recent.filter(person => !blocked.has(person.playerId))} />
      <PeopleSection title={t('safety.page.blocked')} empty={t('safety.page.noBlocked')}
        people={[...known.values()].filter(person => blocked.has(person.playerId))}
        // The recent list was made while the block hid this person's name.
        onUnblocked={load} />
    </>
  );
}

function PeopleSection({ title, help, empty, people, onUnblocked }: {
  title: string; help?: string; empty: string; people: Person[]; onUnblocked?: () => void;
}) {
  const id = useId();
  const section = useRef<HTMLElement>(null);
  const count = useRef(people.length);

  useEffect(() => {
    // The pressed button left with its row, so the focus stays at its list.
    if (people.length < count.current && document.activeElement === document.body) section.current?.focus({ preventScroll: true });
    count.current = people.length;
  }, [people.length]);

  return (
    <section ref={section} tabIndex={-1} aria-labelledby={id} className="mb-8 outline-none">
      <h2 id={id} className="text-lg font-semibold">{title}</h2>
      {help && <p className="mt-1 text-sm text-paper-muted">{help}</p>}
      {people.length === 0 ? <p className="mt-3 text-paper-muted">{empty}</p> : (
        <ul className="mt-2 divide-y divide-sage/30">
          {people.map(({ playerId, name, roomCode }) => (
            <li key={playerId} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3">
              <h3 className="min-w-0 font-medium wrap-anywhere">{name}</h3>
              <SafetyActions target={{ playerId, name, ...(roomCode && { roomCode }) }} onUnblocked={onUnblocked} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

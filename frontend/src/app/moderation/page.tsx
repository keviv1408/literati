'use client';

import Link from 'next/link';
import { notFound } from 'next/navigation';
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { ActionDialog, SignedOutNotice, UnconfirmedSteps } from '@/components/moderation/ModerationActions';
import ModerationCase from '@/components/moderation/ModerationCase';
import ModerationQueue from '@/components/moderation/ModerationQueue';
import { NOTICE } from '@/components/moderation/styles';
import { TEXT } from '@/components/moderation/texts';
import { enter, openCase, useVisit } from '@/components/moderation/visit';
import { useAccount } from '@/contexts/AccountContext';
import { useLanguage } from '@/hooks/useLanguage';
import { t } from '@/lib/i18n';
import type { Person } from '@/lib/moderationApi';

/** Before the server has let someone in, nothing here says what this page is. */
export default function ModerationPage() {
  useLanguage();
  const { session, loading } = useAccount();
  const { moderatorId, access } = useVisit();
  const accountId = session?.user.id;
  const token = session?.access_token;

  useEffect(() => {
    if (accountId && token) void enter(accountId, token);
  }, [accountId, token]);

  const isSameAccount = !accountId || accountId === moderatorId;
  if (isSameAccount && access === 'open') return <ReviewDesk token={token} />;
  if (!loading && (!accountId || (isSameAccount && access === 'denied'))) notFound();
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-4 bg-felt-glow px-4 text-center text-paper">
      {accountId && token && isSameAccount && access === 'failed' && <>
        <h1 className="text-2xl font-bold">{t('game.page.somethingWentWrong')}</h1>
        <button type="button" onClick={() => void enter(accountId, token)}
          className="min-h-11 rounded-xl border border-sage px-5 font-semibold hover:bg-felt-hover">{t('lobby.tryAgain')}</button>
      </>}
    </main>
  );
}

function ReviewDesk({ token }: { token: string | undefined }) {
  const visit = useVisit();
  const { queue, person, details, draft, notice } = visit;
  const isSignedOut = !token || token === visit.refusedToken;
  const heading = useRef<HTMLHeadingElement>(null);
  const queueHeading = useRef<HTMLHeadingElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const wasInCase = useRef(false);

  useEffect(() => { document.title = TEXT.title; });

  useLayoutEffect(() => {
    if (!person && wasInCase.current) (opener.current?.isConnected ? opener.current : queueHeading.current)?.focus();
    wasInCase.current = !!person;
  }, [person]);

  function _open(next: Person, button: HTMLElement) {
    opener.current = button;
    openCase(token, next);
  }

  const _focusHeading = useCallback(() => heading.current?.focus(), []);

  return (
    <main lang="en" className="min-h-dvh bg-felt-glow px-4 py-6 text-paper">
      <div className="mx-auto max-w-2xl space-y-6">
        <div>
          <Link className="mb-2 inline-flex min-h-11 items-center gap-2 text-sm text-gold hover:underline" href="/">
            <span aria-hidden="true">←</span>{TEXT.home}
          </Link>
          <h1 ref={heading} tabIndex={-1} className="font-serif text-3xl outline-none">{TEXT.title}</h1>
        </div>
        {isSignedOut && !draft && <SignedOutNotice />}
        <UnconfirmedSteps entries={visit.unconfirmed} token={token} onDone={_focusHeading} />
        {queue && (
          <div hidden={!!person}>
            <ModerationQueue queue={queue} readAt={visit.queueReadAt} isStale={visit.queueFailed} token={token}
              headingRef={queueHeading} onOpen={_open} />
          </div>
        )}
        {/* In sight only when the browser has closed the question by itself. */}
        {visit.isSending && <p role="status" className={`${NOTICE} sticky top-2 z-10`}>{draft?.needsCase ? TEXT.loading : TEXT.sending}</p>}
        {person && (
          <ModerationCase key={person.playerId} person={person} details={details} failure={visit.caseFailure}
            notice={notice} isConfirmed={!visit.unconfirmed.some(({ logId }) => notice?.kind === 'saved' && notice.logId === logId)}
            isAsking={!!draft} token={token} />
        )}
        {person && details && draft && (
          // A browser can close a dialog on its own while an action is on its way. A new one shows what failed.
          <ActionDialog key={draft.answers} draft={draft} details={details} note={visit.notes[person.playerId] ?? ''}
            isSending={visit.isSending} isSignedOut={isSignedOut} token={token} />
        )}
      </div>
    </main>
  );
}

'use client';

import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode, type Ref } from 'react';
import { useLanguage } from '@/hooks/useLanguage';
import { t } from '@/lib/i18n';
import { safetyCode } from '@/lib/safetyAnswer';
import {
  getReportableLines, REPORT_REASONS, sendReport,
  type ReportableLine, type ReportKind, type ReportReason, type SafetyTarget,
} from '@/lib/safetyApi';
import ModalDialog from './ModalDialog';

const _BUTTON = 'min-h-11 rounded-lg border border-sage px-4 font-semibold hover:bg-felt-hover focus-visible:outline-2';
const _NOTE_LENGTH = 500;

interface ReportDialogProps {
  target: SafetyTarget;
  isAdult: boolean;
  /** The last custom line of this player in this room. */
  heard: ReportableLine | null;
  isBlocked: boolean;
  /** Runs a request with this player's token. It has to stay the same function. */
  send: <T>(request: (token: string) => Promise<T>) => Promise<T>;
  onBlock: () => void;
  onClose: () => void;
}

export default function ReportDialog({ isBlocked, onBlock, ...props }: ReportDialogProps) {
  const [isSent, setIsSent] = useState(false);
  return isSent ? <ReportSent name={props.target.name} onBlock={isBlocked ? undefined : onBlock} onClose={props.onClose} />
    : <ReportForm {...props} onSent={() => setIsSent(true)} />;
}

function _failure(error: unknown, target: SafetyTarget): string {
  const status = (error as { status?: number } | null)?.status;
  if (status === 429) return t('safety.report.errors.limit');
  if (status === 404) return t(target.playerId ? 'safety.report.errors.notShared' : 'safety.report.errors.gone');
  return t(safetyCode(error) === 'line_unknown' ? 'safety.report.errors.lineUnknown' : 'safety.report.errors.failed');
}

function ReportForm({ target, isAdult, heard, send, onSent, onClose }: Omit<ReportDialogProps, 'isBlocked' | 'onBlock'> & { onSent: () => void }) {
  useLanguage();
  const id = useId();
  // A profile page only knows the name, so there is nothing else to report from it.
  const isNameOnly = !target.playerId;
  const hasLines = isAdult && !!target.playerId && !!target.roomCode;
  const [lines, setLines] = useState<ReportableLine[]>(hasLines && heard ? [heard] : []);
  const [linesFailed, setLinesFailed] = useState(false);
  const [kind, setKind] = useState<ReportKind | null>(isNameOnly ? 'name' : target.lineId ? 'line' : null);
  const [lineId, setLineId] = useState(target.lineId ?? heard?.lineId);
  const [reason, setReason] = useState<ReportReason | null>(null);
  const [note, setNote] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const sending = useRef<AbortController | null>(null);
  const whatGroup = useRef<HTMLFieldSetElement>(null);

  const _loadLines = useCallback(() => {
    if (hasLines) send(token => getReportableLines(token, target)).then(setLines, () => setLinesFailed(true));
  }, [hasLines, send, target]);
  useEffect(_loadLines, [_loadLines]);

  const kinds: ReportKind[] = ['name'];
  if (lines.length > 0) kinds.push('line');
  if (isAdult) kinds.push('voice');
  kinds.push('other');
  const isComplete = !!kind && kinds.includes(kind) && !!reason && (kind !== 'line' || lines.some(line => line.lineId === lineId));

  async function _submit(event: FormEvent) {
    event.preventDefault();
    if (!isComplete || sending.current) return;
    const attempt = new AbortController();
    sending.current = attempt;
    setIsSending(true);
    setFailure(null);
    try {
      await send(token => sendReport(token, target, {
        kind, reason, note: note.trim() || undefined, lineId: kind === 'line' ? lineId : undefined,
      }, attempt.signal));
      onSent();
    } catch (error) {
      setFailure(error);
      setIsSending(false);
      sending.current = null;
    }
  }

  function _cancel() {
    sending.current?.abort();
    onClose();
  }

  return (
    <ModalDialog labelledBy={`${id}-title`} onClose={_cancel}>
      <div className="flex items-start justify-between gap-3">
        <h2 id={`${id}-title`} className="min-w-0 pt-2 text-xl font-bold leading-snug wrap-anywhere">
          {isNameOnly ? t('safety.report.name') : t('safety.report.player', { name: target.name })}
        </h2>
        <button type="button" onClick={_cancel} className={`${_BUTTON} shrink-0`}>{t('lobby.cancel')}</button>
      </div>
      <form onSubmit={_submit} className="space-y-4">
        {isNameOnly ? <p className="font-semibold wrap-anywhere">{target.name}</p> : (
          <Choices ref={whatGroup} legend={t('safety.report.what')} columns>
            {kinds.map(option => (
              <Choice key={option} name={`${id}-kind`} isPicked={kind === option} onPick={() => setKind(option)}>
                {t(`safety.report.kinds.${option}`)}
              </Choice>
            ))}
          </Choices>
        )}
        {linesFailed && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <p role="alert">{t('safety.report.linesFailed')}</p>
            <button type="button" onClick={() => { setLinesFailed(false); _loadLines(); whatGroup.current?.focus(); }}
              className="min-h-11 font-semibold text-gold underline underline-offset-4">{t('safety.page.retry')}</button>
          </div>
        )}
        {kind === 'line' && lines.length > 0 && (
          <Choices legend={t('safety.report.which')}>
            {lines.map(line => (
              <Choice key={line.lineId} name={`${id}-line`} isPicked={lineId === line.lineId} onPick={() => setLineId(line.lineId)}>
                <q lang="en">{line.text}</q>
              </Choice>
            ))}
          </Choices>
        )}
        <Choices legend={t('safety.report.why')} columns>
          {REPORT_REASONS.map(option => (
            <Choice key={option} name={`${id}-reason`} isPicked={reason === option} onPick={() => setReason(option)}>
              {t(`safety.report.reasons.${option}`)}
            </Choice>
          ))}
        </Choices>
        <div>
          <label htmlFor={`${id}-note`} className="mb-1.5 block font-semibold">{t('safety.report.note')}</label>
          <textarea id={`${id}-note`} rows={3} maxLength={_NOTE_LENGTH} value={note} onChange={event => setNote(event.target.value)}
            className="w-full rounded-xl border border-sage bg-felt-inset px-3 py-2 text-base text-paper focus:outline-none focus:ring-2 focus:ring-sage" />
        </div>
        {failure != null && <p role="alert" className="text-sm text-red-300">{_failure(failure, target)}</p>}
        {/* Not disabled while it sends: that would drop the keyboard focus. */}
        <button type="submit" disabled={!isComplete} aria-disabled={isSending}
          className="min-h-11 w-full rounded-xl bg-copper px-4 py-2 font-semibold text-felt enabled:hover:bg-copper-hover disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:opacity-60">
          {t(isSending ? 'safety.report.sending' : 'safety.report.send')}
        </button>
      </form>
    </ModalDialog>
  );
}

function Choices({ ref, legend, columns = false, children }: { ref?: Ref<HTMLFieldSetElement>; legend: string; columns?: boolean; children: ReactNode }) {
  return (
    <fieldset ref={ref} tabIndex={ref ? -1 : undefined} className="rounded-lg focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-gold">
      <legend className="mb-1 font-semibold">{legend}</legend>
      {/* A phone's large text does not change rem, so an option takes a whole row once a word does not fit into half of it. */}
      <div className={columns ? 'flex flex-wrap gap-x-3 *:max-w-full *:grow *:basis-full min-[22rem]:*:basis-[45%] [&_span]:wrap-break-word' : 'grid'}>{children}</div>
    </fieldset>
  );
}

function Choice({ name, isPicked, onPick, children }: { name: string; isPicked: boolean; onPick: () => void; children: ReactNode }) {
  return (
    <label className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-lg px-1 text-sm hover:bg-felt-hover">
      <input type="radio" name={name} checked={isPicked} onChange={onPick} className="size-5 shrink-0 accent-gold" />
      <span className="min-w-0 wrap-anywhere">{children}</span>
    </label>
  );
}

function ReportSent({ name, onBlock, onClose }: { name: string; onBlock?: () => void; onClose: () => void }) {
  useLanguage();
  const id = useId();
  return (
    <ModalDialog labelledBy={`${id}-title`} describedBy={`${id}-text`} onClose={onClose}>
      <h2 id={`${id}-title`} className="text-xl font-bold">{t('safety.report.sent')}</h2>
      <p id={`${id}-text`} className="leading-relaxed wrap-anywhere">{t('safety.report.thanks', { name })}</p>
      <div className="flex flex-row-reverse flex-wrap gap-2">
        <button type="button" onClick={onClose} className={_BUTTON}>{t('safety.report.done')}</button>
        {onBlock && <button type="button" onClick={onBlock} className={`${_BUTTON} border-copper/70 text-copper wrap-anywhere`}>{t('safety.block.player', { name })}</button>}
      </div>
    </ModalDialog>
  );
}

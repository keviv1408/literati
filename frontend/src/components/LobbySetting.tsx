import { useId, type ReactNode } from 'react';
import { t } from '@/lib/i18n';

interface LobbySettingProps {
  children?: ReactNode;
  showStatus?: boolean;
  label: string;
  description: string;
  enabled: boolean;
  disabled: boolean;
  onChange?: (enabled: boolean) => void;
}

export default function LobbySetting({ label, description, enabled, disabled, onChange, children, showStatus = true }: LobbySettingProps) {
  const descriptionId = useId();
  const status = enabled ? t('lobby.on') : t('lobby.off');

  return (
    <div className="rounded-xl border border-sage/30 bg-felt-panel px-4 py-2 text-paper">
      <div className="flex items-center justify-between gap-3">
        <div>
          <p className="text-sm font-semibold">{label}</p>
          <p id={descriptionId} className="text-pretty text-xs text-paper-muted">{description}</p>
        </div>
        {showStatus && (onChange ? (
          <button type="button" role="switch" aria-label={label} aria-describedby={descriptionId} aria-checked={enabled}
            disabled={disabled} onClick={() => onChange(!enabled)}
            className="flex min-h-11 shrink-0 items-center gap-2 rounded-lg px-2 text-sm font-semibold enabled:hover:bg-felt-hover focus-visible:outline-2 focus-visible:outline-sage disabled:cursor-not-allowed disabled:opacity-50">
            {status}
            <span aria-hidden="true" className={`flex w-9 rounded-full p-0.5 ${enabled ? 'justify-end bg-sage' : 'justify-start bg-slate-600'}`}>
              <span className="h-4 w-4 rounded-full bg-white shadow" />
            </span>
          </button>
        ) : <span className="shrink-0 text-sm font-semibold">{status}</span>)}
      </div>
      {children && <div className="mt-2">{children}</div>}
    </div>
  );
}

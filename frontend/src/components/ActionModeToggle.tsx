import { t } from '@/lib/i18n';

interface ActionModeToggleProps {
  declareMode: boolean;
  disabled?: boolean;
  onChange: (declare: boolean) => void;
}

export default function ActionModeToggle({ declareMode, disabled, onChange }: ActionModeToggleProps) {
  return (
    <div className="relative z-1 flex items-center rounded-full bg-slate-700/70 p-0.5"
      role="radiogroup" aria-label={t('game.ActionModeToggle.actionMode')} data-testid="ask-declare-toggle">
      {([false, true] as const).map(declare => {
        const label = declare ? t('game.actions.declare') : t('game.actions.ask');
        const selected = declareMode === declare;
        return (
          <button key={String(declare)} type="button" role="radio" aria-checked={selected}
            disabled={disabled} data-testid={declare ? 'toggle-declare' : 'toggle-ask'}
            onClick={() => { if (!selected) onChange(declare); }}
            className="group relative rounded-full before:absolute before:inset-x-0 before:-inset-y-2.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:opacity-50">
            <span className={[
              'button-face block rounded-full px-3 py-1 text-xs font-semibold',
              declare ? '[--button-light:var(--color-violet-400)]' : '[--button-light:var(--color-emerald-400)]',
              selected ? `${declare ? 'bg-violet-600' : 'bg-emerald-700'} text-white` : 'text-slate-300 group-hover:bg-slate-600 group-hover:text-white',
            ].join(' ')}>{label}</span>
          </button>
        );
      })}
    </div>
  );
}

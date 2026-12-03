import { useId } from 'react';
import { t } from '@/lib/i18n';
import { BOT_DIFFICULTIES, type BotDifficulty } from '@/types/game';

export default function BotDifficultySelect({ value, onChange, disabled }: {
  value: BotDifficulty;
  onChange: (difficulty: BotDifficulty) => void;
  disabled?: boolean;
}) {
  const groupId = useId();
  return (
    <div className="rounded-xl border border-sage/30 bg-felt-panel px-4 py-3 text-paper">
      <fieldset disabled={disabled} className="min-w-0">
        <legend className="mb-2 text-sm font-semibold">{t('lobby.botDifficulty')}</legend>
        <div className="grid grid-cols-3 gap-1 rounded-xl bg-felt-inset p-1">
          {BOT_DIFFICULTIES.map(mode => (
            <label key={mode} className="relative min-w-0">
              <input
                type="radio"
                name={groupId}
                value={mode}
                checked={value === mode}
                onChange={() => onChange(mode)}
                aria-describedby={`${groupId}-${mode}`}
                className="peer absolute inset-0 z-10 m-0 size-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
              />
              <span className={`flex min-h-11 items-center justify-center gap-2 rounded-lg px-1 text-sm font-semibold
                peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-gold
                peer-disabled:opacity-60 motion-safe:transition-[background-color,color,scale] motion-safe:duration-150
                motion-safe:peer-enabled:peer-active:scale-[0.96]
                ${value === mode ? 'bg-paper text-felt shadow-sm' : 'text-paper-muted peer-enabled:peer-hover:bg-felt-hover peer-enabled:peer-hover:text-paper'}`}>
                <span aria-hidden="true" className={`size-2 shrink-0 rotate-45 rounded-[1px] border border-current ${value === mode ? 'bg-current' : ''}`} />
                {t(`lobby.botLevels.${mode}`)}
              </span>
            </label>
          ))}
        </div>
        <div className="mt-2 grid text-pretty text-xs leading-relaxed text-paper-muted">
          {BOT_DIFFICULTIES.map(mode => (
            <p key={mode} id={`${groupId}-${mode}`} className={`col-start-1 row-start-1 ${value === mode ? '' : 'invisible'}`}>
              {t(`lobby.botLevelHelp.${mode}`)}
            </p>
          ))}
        </div>
      </fieldset>
    </div>
  );
}

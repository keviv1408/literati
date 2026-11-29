import { t } from '@/lib/i18n';

interface DeclarationTurnPassPromptProps {
  isMyTurn: boolean;
  chooserName: string | null;
  pending: boolean;
}

export default function DeclarationTurnPassPrompt({
  isMyTurn,
  chooserName,
  pending,
}: DeclarationTurnPassPromptProps) {
  let message = t('declarations.choosingNext', { name: chooserName ?? t('game.labels.someone') });
  if (isMyTurn) {
    message = pending ? t('game.labels.passingTheTurn') : t('game.labels.tapAHighlightedTeammateToPlayNext');
  }
  return (
    <span
      role="status"
      className={`text-sm font-medium ${isMyTurn ? 'text-cyan-100' : 'text-slate-200'}`}
      data-testid={isMyTurn ? 'turn-pass-action-prompt' : 'waiting-prompt'}
    >
      {message}
    </span>
  );
}

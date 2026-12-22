import { t } from '@/lib/i18n';

interface DeclarationTurnPassPromptProps {
  isMyTurn: boolean;
  canGoAgain: boolean;
  chooserName: string | null;
  pending: boolean;
  goingAgain?: boolean;
}

export default function DeclarationTurnPassPrompt({
  isMyTurn,
  canGoAgain,
  chooserName,
  pending,
  goingAgain,
}: DeclarationTurnPassPromptProps) {
  let message = t('declarations.choosingNext', { name: chooserName ?? t('game.labels.someone') });
  if (isMyTurn) {
    message = canGoAgain ? t('game.labels.goAgainOrPass') : t('game.labels.tapAHighlightedTeammateToPlayNext');
    if (pending) message = t(goingAgain ? 'game.labels.yourTurn' : 'game.labels.passingTheTurn');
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

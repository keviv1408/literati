import { t } from '@/lib/i18n';
import { supportMail } from '@/lib/supportMail';

export default function ReportProblem({ path, roomCode }: { path: string; roomCode?: string | null }) {
  return <a href={supportMail(path, roomCode)} className="text-sm text-sage underline underline-offset-4">
    {t('support.report')}
  </a>;
}

import { SignInNoticeVisit } from '@/components/InAppSignInNotice';

export default function Template({ children }: { children: React.ReactNode }) {
  return (
    <div className="animate-page-enter">
      <SignInNoticeVisit>{children}</SignInNoticeVisit>
    </div>
  );
}

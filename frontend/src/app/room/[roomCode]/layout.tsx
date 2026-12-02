import type { Metadata } from 'next';
import PrivatePageLayout, { metadata as privateMetadata } from '@/components/PrivatePageLayout';
import { linkPreview } from '@/lib/linkPreview';

export const metadata: Metadata = {
  ...privateMetadata,
  ...linkPreview("You're invited to a Literati table", 'Join your friends for a game of Literature.'),
};

export default PrivatePageLayout;

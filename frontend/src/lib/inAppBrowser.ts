import { isAndroidBuild } from './appPaths';

export function isInAppBrowser(userAgent: string): boolean {
  return !isAndroidBuild() && /Instagram|FBAN|FBAV|FB_IAB|Messenger|TikTok|musical_ly|BytedanceWebview|Snapchat|\bLine\/|LinkedInApp|Android[^)]*; wv\b/i.test(userAgent);
}

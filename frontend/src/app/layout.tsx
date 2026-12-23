import { RewardsProvider } from '@/contexts/RewardsContext';
import { LANGUAGES, LANGUAGE_STORAGE_KEY, t } from '@/lib/i18n';
import { isAndroidBuild } from '@/lib/appPaths';
import { linkPreview, siteOrigin } from '@/lib/linkPreview';
import { supabaseUrl } from '@/lib/supabase/config';
import TranslationProvider from '@/components/TranslationProvider';
import type { Metadata, Viewport } from 'next';
import { Geist, Geist_Mono } from 'next/font/google';
import './globals.css';
import '@/components/game-table.css';
import AccountNicknameGate from '@/components/AccountNicknameGate';
import { AccountProvider } from '@/contexts/AccountContext';
import { GuestProvider } from '@/contexts/GuestContext';
import { SafetyProvider } from '@/contexts/SafetyContext';
import GuestNameModal from '@/components/GuestNameModal';
import ServiceWorkerRegistrar from '@/components/ServiceWorkerRegistrar';

const geistSans = Geist({
  variable: '--font-geist-sans',
  subsets: ['latin'],
});

const geistMono = Geist_Mono({
  variable: '--font-geist-mono',
  subsets: ['latin'],
});

const sessionCookie = `sb-${new URL(supabaseUrl).hostname.split('.')[0]}-auth-token`;

// A saved preference can differ from the English in the static HTML.
const languageBootstrap = `(() => {
  try {
    const key = ${JSON.stringify(sessionCookie)};
    const hasSession = document.cookie.split(/;\\s*/).some(cookie =>
      cookie.startsWith(key + '=') || cookie.startsWith(key + '.0='));
    if (!hasSession) {
      const saved = localStorage.getItem(${JSON.stringify(LANGUAGE_STORAGE_KEY)});
      if (!${JSON.stringify(LANGUAGES)}.includes(saved) || saved === document.documentElement.lang) return;
    }
    document.documentElement.setAttribute('data-language-pending', '');
    window.addEventListener('error', event => {
      if (event.target instanceof HTMLScriptElement && event.target.src.startsWith(location.origin + '/_next/')) {
        document.documentElement.removeAttribute('data-language-pending');
      }
    }, true);
  } catch {}
})()`;

export const metadata: Metadata = {
  ...(!isAndroidBuild() && { metadataBase: siteOrigin, ...linkPreview() }),
  appleWebApp: {
    capable: true,
    statusBarStyle: 'black-translucent',
    title: t('home.literati'),
  },
  icons: {
    icon: [
      { url: '/icons/icon-192x192.png', sizes: '192x192', type: 'image/png' },
      { url: '/icons/icon-512x512.png', sizes: '512x512', type: 'image/png' },
    ],
    apple: [{ url: '/icons/apple-touch-icon.png', sizes: '180x180' }],
  },
};

export const viewport: Viewport = {
  themeColor: '#064e3b', // emerald-950
  width: 'device-width',
  initialScale: 1,
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: languageBootstrap }} />
      </head>
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased`}
      >
        <AccountProvider>
          <TranslationProvider>
            <GuestProvider>
              <SafetyProvider>
                <RewardsProvider><AccountNicknameGate>{children}</AccountNicknameGate></RewardsProvider>
                <GuestNameModal />
              </SafetyProvider>
              <ServiceWorkerRegistrar />
            </GuestProvider>
          </TranslationProvider>
        </AccountProvider>
      </body>
    </html>
  );
}

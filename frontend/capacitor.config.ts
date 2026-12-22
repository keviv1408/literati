import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.literationline.app',
  appName: 'Literati',
  webDir: 'out',
  plugins: {
    // The app is dark green, also on a phone in light mode.
    SystemBars: { style: 'DARK' },
    SocialLogin: { providers: { google: true, facebook: false, apple: false, twitter: false } },
  },
  android: { backgroundColor: '#102f29' },
};

export default config;

import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  env: {
    FRONTEND_URL: process.env.FRONTEND_URL ? new URL(process.env.FRONTEND_URL).origin : '',
  },
  ...(process.env.NEXT_PUBLIC_BUILD_TARGET === 'android'
    ? { output: 'export', pageExtensions: ['android.tsx', 'android.ts'] }
    : {
        async headers() {
          // Sounds, cards and creature art keep their URLs forever, so changed files need new names.
          const media = ['/sounds/:path*', '/cards/:path*', '/creatures/:path*'];
          return [
            ...media.map(source => ({
              source,
              headers: [{ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' }],
            })),
            {
              source: '/icons/:path*',
              headers: [{ key: 'Cache-Control', value: 'public, max-age=604800' }],
            },
          ];
        },
      }),
};

export default nextConfig;

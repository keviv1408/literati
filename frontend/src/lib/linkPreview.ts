import type { Metadata } from 'next';
import en from '@/locales/en.json';

export const siteOrigin = new URL(process.env.FRONTEND_URL || 'https://literationline.com');

export function linkPreview(title = en.app.title, description = en.app.description): Metadata {
  const images = [{
    url: new URL('/opengraph-image', siteOrigin),
    width: 1200,
    height: 630,
    alt: 'Literati. The team card game of memory and deduction.',
  }];
  return {
    openGraph: { type: 'website', siteName: en.home.literati, title, description, images },
    twitter: { card: 'summary_large_image', title, description, images },
  };
}

import type { MetadataRoute } from 'next';
import { siteOrigin } from '@/lib/linkPreview';

export default function sitemap(): MetadataRoute.Sitemap {
  return ['/', '/tutorial', '/privacy.html', '/terms.html'].map(path => ({
    url: new URL(path, siteOrigin).href,
  }));
}

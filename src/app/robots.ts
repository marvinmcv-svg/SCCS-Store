import type { MetadataRoute } from 'next';

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      // AI training/scraping crawlers: no value for a school store, lots of traffic.
      {
        userAgent: ['GPTBot', 'ClaudeBot', 'anthropic-ai', 'CCBot', 'Bytespider', 'Amazonbot', 'meta-externalagent', 'PerplexityBot', 'Google-Extended', 'Applebot-Extended', 'DataForSeoBot', 'AhrefsBot', 'SemrushBot', 'MJ12bot', 'PetalBot'],
        disallow: '/',
      },
      // Everyone else: the catalog only. Account, admin and API pages are
      // server-rendered per request, and query strings multiply them.
      {
        userAgent: '*',
        allow: '/',
        disallow: ['/api/', '/admin', '/en/admin', '/bag', '/en/bag', '/checkout', '/en/checkout', '/profile', '/en/profile', '/orders', '/en/orders', '/login', '/en/login', '/register', '/en/register', '/design', '/en/design', '/*?*'],
      },
    ],
  };
}

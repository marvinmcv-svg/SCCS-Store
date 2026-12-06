import type { MetadataRoute } from 'next';

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      // Training and SEO crawlers have no value for a school store and
      // were re-fetching uncached product images from the origin.
      {
        userAgent: [
          'GPTBot',
          'ClaudeBot',
          'anthropic-ai',
          'CCBot',
          'Bytespider',
          'Amazonbot',
          'meta-externalagent',
          'PerplexityBot',
          'Google-Extended',
          'Applebot-Extended',
          'DataForSeoBot',
          'AhrefsBot',
          'SemrushBot',
          'MJ12bot',
          'PetalBot',
        ],
        disallow: '/',
      },
      {
        userAgent: '*',
        allow: '/',
        disallow: ['/api/', '/admin', '/en/admin', '/bag', '/en/bag', '/checkout', '/en/checkout', '/profile', '/en/profile', '/orders', '/en/orders', '/login', '/en/login', '/register', '/en/register', '/design', '/en/design', '/*?*'],
      },
    ],
  };
}

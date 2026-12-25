import type * as Preset from '@docusaurus/preset-classic';
import type { Config } from '@docusaurus/types';

// const config: Config = {
//   title: 'My Site',
//   favicon: 'img/favicon.ico',
//   presets: [
//     [
//       'classic',
//       {
//         /* Your preset config here */
//       } satisfies Preset.Options,
//     ],
//   ],

//   themeConfig: {
//     /* Your theme config here */
//   } satisfies Preset.ThemeConfig,
// };

const config: Config = {
  title: 'Jetstream',
  tagline: 'Documentation',
  url: 'https://docs.getjetstream.app',
  baseUrl: '/',
  // Brand images live in libs/shared/assets and are exposed here under /images/**; ./static keeps robots.txt etc.
  staticDirectories: ['static', '../../libs/shared/assets/public'],
  onBrokenLinks: 'throw',
  favicon: 'images/favicon-docs.ico',
  organizationName: 'jetstream', // Usually your GitHub org/user name.
  projectName: 'jetstream', // Usually your repo name.
  trailingSlash: false,
  future: {
    faster: true,
    v4: true,
  },
  markdown: {
    hooks: {
      onBrokenMarkdownImages: 'throw',
      onBrokenMarkdownLinks: 'throw',
    },
  },
  i18n: {
    defaultLocale: 'en',
    locales: ['en'],
  },
  presets: [
    [
      '@docusaurus/preset-classic',
      {
        docs: {
          sidebarPath: 'sidebars.ts',
          sidebarCollapsed: false,
          routeBasePath: '/',
          editUrl: 'https://github.com/jetstreamapp/jetstream/tree/main/apps/docs/',
        },
        // The default preset blog is disabled; release notes are served by the
        // dedicated `@docusaurus/plugin-content-blog` instance configured below.
        blog: false,
        theme: {
          customCss: ['./src/css/custom.css'],
        },
        sitemap: {
          changefreq: 'weekly' as any, // FIXME: figure out how to use enum
          priority: 0.5,
          // Pagination and tag listings duplicate the individual release notes, which stay in the sitemap
          ignorePatterns: ['/release-notes/page/**', '/release-notes/tags/**'],
        },
      } satisfies Preset.Options,
    ],
  ],
  themes: [
    [
      // Builds the search index from the generated pages on every production build (not available with `docusaurus start`)
      '@easyops-cn/docusaurus-search-local',
      {
        docsRouteBasePath: '/',
        // Release notes outnumber the docs pages and would crowd them out of the results
        indexBlog: false,
        hashed: true,
        highlightSearchTermsOnTargetPage: true,
        explicitSearchResultPath: true,
      },
    ],
  ],
  plugins: [
    [
      '@docusaurus/plugin-content-blog',
      {
        id: 'release-notes',
        routeBasePath: 'release-notes',
        path: './release-notes',
        blogTitle: 'Release notes',
        blogDescription: "What's new in Jetstream.",
        blogSidebarTitle: 'All releases',
        blogSidebarCount: 'ALL',
        showReadingTime: false,
        editUrl: 'https://github.com/jetstreamapp/jetstream/tree/main/apps/docs/',
        feedOptions: {
          type: 'all',
          title: 'Jetstream release notes',
          copyright: `Copyright © ${new Date().getFullYear()} Jetstream.`,
        },
      },
    ],
  ],
  themeConfig: {
    colorMode: {
      defaultMode: 'dark',
    },
    image: 'images/jetstream-logo-1200w-white-border.png',
    navbar: {
      logo: {
        alt: 'Jetstream logo',
        src: 'images/jetstream-logo.svg',
        srcDark: 'images/jetstream-logo-inverse.svg',
      },
      items: [
        {
          to: '/release-notes',
          label: 'Release notes',
          position: 'right',
        },
        {
          href: 'https://getjetstream.app',
          label: 'Jetstream',
          position: 'right',
        },
      ],
    },
    footer: {
      style: 'dark',
      links: [
        {
          title: 'Jetstream',
          items: [
            {
              href: 'https://getjetstream.app',
              label: 'Jetstream',
            },
            {
              href: 'mailto:support@getjetstream.app',
              label: 'Contact Us',
            },
          ],
        },
        {},
        {
          title: 'Legal',
          items: [
            {
              href: 'https://getjetstream.app/terms-of-service/',
              label: 'Terms of Service',
            },
            {
              href: 'https://getjetstream.app/subprocessors/',
              label: 'Data Sub-Processors',
            },
            {
              href: 'https://getjetstream.app/privacy/',
              label: 'Privacy Policy',
            },
          ],
        },
      ],
      copyright: `Copyright © ${new Date().getFullYear()} Jetstream.`,
    },
  } satisfies Preset.ThemeConfig,
};

export default config;

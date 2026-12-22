/** Chrome Web Store id of the Jetstream extension. The manifest `key` gives unpacked builds this same id. */
const PUBLISHED_WEB_EXTENSION_ID_CHROME = 'nhahnhcpbhlkmpkdgbbadffnhblhlomm';

export const ENVIRONMENT = {
  BILLING_ENABLED: process.env.NX_PUBLIC_BILLING_ENABLED === 'true',
  CLIENT_URL: process.env.NX_PUBLIC_CLIENT_URL || 'https://getjetstream.app/app',
  SERVER_URL: process.env.NX_PUBLIC_SERVER_URL || 'https://getjetstream.app',
  CAPTCHA_KEY: process.env.NX_PUBLIC_CAPTCHA_KEY || null,
  /**
   * The Google Drive picker page only hands the Google access token to this Chrome extension (plus the
   * client and server origins above). Null only on the dev server, where any Chrome extension is accepted.
   */
  WEB_EXTENSION_ID_CHROME:
    process.env.NX_PUBLIC_WEB_EXTENSION_ID_CHROME || (process.env.NODE_ENV === 'development' ? null : PUBLISHED_WEB_EXTENSION_ID_CHROME),
};

export const ROUTES = {
  HOME: '/',
  ABOUT: '/about',
  BLOG: '/blog',
  blogPost: (slug: string) => `/blog/post/${slug}`,
  PRIVACY: '/privacy',
  TERMS_OF_SERVICE: '/terms-of-service',
  SUB_PROCESSORS: '/subprocessors',
  DPA: '/dpa',
  DESKTOP: '/desktop-app',
  BROWSER_EXTENSIONS: '/browser-extensions',
  PRICING: '/pricing',
  EXTERNAL: {
    DOCS: 'https://docs.getjetstream.app',
    DOCS_PERMISSION_ANALYSIS: 'https://docs.getjetstream.app/permission-analysis',
    DOCS_DATA_ANALYSIS: 'https://docs.getjetstream.app/data-analysis',
    DOCS_DATA_HISTORY: 'https://docs.getjetstream.app/load/data-history',
    APP_EXCHANGE: 'https://appexchange.salesforce.com/appxListingDetail?listingId=1a2b1a6e-013e-40b9-9113-3481282cb415',
    STATUS: 'https://status.getjetstream.app',
    TRUST_CENTER: 'https://trust.upguard.com/3be075a6-bfdf-4133-8b38-35057abfebae',
    SUPPORT_EMAIL: 'mailto:support@getjetstream.app',
    DISCORD: 'https://discord.gg/sfxd',
    GITHUB_ISSUE: 'https://github.com/jetstreamapp/jetstream/issues',
    GITHUB_SPONSOR: 'https://github.com/sponsors/jetstreamapp',
    CHROME_EXTENSION: 'https://chromewebstore.google.com/detail/jetstream/nhahnhcpbhlkmpkdgbbadffnhblhlomm',
    FIREFOX_EXTENSION: 'https://addons.mozilla.org/en-US/firefox/addon/jetstreamapp',
  },
  AUTH: {
    _root_path: '/auth/',
    login: '/auth/login/',
    signup: '/auth/signup/',
    resetPassword: '/auth/password-reset',
    resetPasswordVerify: '/auth/password-reset/verify',
    emailChangeConfirm: '/auth/email-change/confirm',
    emailChangeCancel: '/auth/email-change/cancel',
    verify: `/auth/verify`,
    api_csrf: `/api/auth/csrf`,
    api_logout: `/api/auth/logout`,
    api_otp_enroll: `/api/auth/2fa-otp/enroll`,
    api_providers: `/api/auth/providers`,
    api_session: `/api/auth/session`,
    api_verify: `/api/auth/verify`,
    api_verify_resend: `/api/auth/verify/resend`,
    api_reset_password_init: `/api/auth/password/reset/init`,
    api_reset_password_verify: `/api/auth/password/reset/verify`,
    api_email_change_confirm: `/api/auth/email-change/confirm`,
    api_email_change_cancel: `/api/auth/email-change/cancel`,
    api_email_unsubscribe: `/api/auth/email-unsubscribe`,
    api_sso_discover: `/api/auth/sso/discover`,
    api_sso_start: `/api/auth/sso/start`,
    accept_terms: `/auth/accept-terms`,
    api_accept_terms: `/api/auth/accept-terms`,
  },
  API: {
    desktop_downloads: `${process.env.NX_PUBLIC_SERVER_URL || 'https://getjetstream.app'}/desktop-assets/downloads`,
  },
};

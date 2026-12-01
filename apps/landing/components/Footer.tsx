import Link from 'next/link';
import { ROUTES } from '../utils/environment';
import { INTENT_PAGES } from './intent/intent-pages-data';
import { Soc2Badge } from './Soc2Badge';

interface FooterNavItem {
  name: string;
  href: string;
  /** Set for external links, which render as a plain anchor instead of a client-side route */
  target?: string;
}

const footerNavigation: Record<'support' | 'resources' | 'legal', FooterNavItem[]> = {
  support: [
    { name: 'Documentation', href: ROUTES.EXTERNAL.DOCS, target: '_blank' },
    { name: 'Status', href: ROUTES.EXTERNAL.STATUS, target: '_blank' },
    { name: 'Ask a question', href: ROUTES.EXTERNAL.DISCORD, target: '_blank' },
    { name: 'File an issue', href: ROUTES.EXTERNAL.GITHUB_ISSUE, target: '_blank' },
    { name: 'Contact Us', href: ROUTES.EXTERNAL.SUPPORT_EMAIL, target: '_blank' },
  ],
  resources: [
    { name: 'Blog', href: ROUTES.BLOG },
    { name: 'Desktop Application', href: ROUTES.DESKTOP },
    { name: 'Browser Extensions', href: ROUTES.BROWSER_EXTENSIONS },
    ...INTENT_PAGES.map(({ name, route }) => ({ name, href: route })),
  ],
  legal: [
    { name: 'About', href: ROUTES.ABOUT },
    { name: 'Privacy & Security', href: ROUTES.PRIVACY },
    { name: 'Trust Center', href: ROUTES.EXTERNAL.TRUST_CENTER, target: '_blank' },
    { name: 'Accessibility', href: `${ROUTES.EXTERNAL.DOCS}/accessibility`, target: '_blank' },
    { name: 'Terms of Service', href: ROUTES.TERMS_OF_SERVICE },
    { name: 'Data Processing Agreement', href: ROUTES.DPA },
    { name: 'Data Sub-Processors', href: ROUTES.SUB_PROCESSORS },
  ],
};

const FOOTER_LINK_CLASS_NAME = 'text-base text-gray-500 hover:text-gray-900';

const FooterNavLink = ({ name, href, target }: FooterNavItem) => {
  if (target) {
    return (
      <a href={href} className={FOOTER_LINK_CLASS_NAME} target={target} rel="noreferrer">
        {name}
      </a>
    );
  }
  return (
    <Link href={href} className={FOOTER_LINK_CLASS_NAME}>
      {name}
    </Link>
  );
};

export interface FooterProps {
  omitLinks?: string[];
}

export const Footer = ({ omitLinks = [] }: FooterProps) => (
  <footer className="bg-gray-50" aria-labelledby="footer-heading">
    <h2 id="footer-heading" className="sr-only">
      Footer
    </h2>
    <div className="max-w-md mx-auto pt-12 px-4 sm:max-w-7xl sm:px-6 lg:pt-16 lg:px-8">
      <div className="xl:grid xl:grid-cols-3 xl:gap-8">
        <div className="space-y-8 xl:col-span-1">
          <Link href={ROUTES.HOME}>
            <img className="h-12" src="/assets/images/jetstream-logo.svg" alt="Jetstream" />
          </Link>
          <p className="text-gray-500 text-base">Providing tools to help you get your job done faster.</p>
          <Soc2Badge className="inline-block" imageClassName="h-28 w-auto" />
          <a
            href={ROUTES.EXTERNAL.APP_EXCHANGE}
            className="block text-base text-gray-500 hover:text-gray-900"
            target="_blank"
            rel="noreferrer"
          >
            Find us on the Salesforce AppExchange &rarr;
          </a>
        </div>
        <div className="mt-12 grid grid-cols-3 gap-8 xl:mt-0 xl:col-span-2">
          <div className="md:grid md:grid-cols-1 md:gap-8">
            <div className="mt-12 md:mt-0">
              <h3 className="text-sm font-semibold text-gray-600 tracking-wider uppercase">Support</h3>
              <ul className="mt-4 space-y-4">
                {footerNavigation.support
                  .filter((item) => !omitLinks.includes(item.href))
                  .map((item) => (
                    <li key={item.name}>
                      <FooterNavLink {...item} />
                    </li>
                  ))}
              </ul>
            </div>
          </div>
          <div>
            <h3 className="text-sm font-semibold text-gray-600 tracking-wider uppercase">Resources</h3>
            <ul className="mt-4 space-y-4">
              {footerNavigation.resources
                .filter((item) => !omitLinks.includes(item.href))
                .map((item) => (
                  <li key={item.name}>
                    <FooterNavLink {...item} />
                  </li>
                ))}
            </ul>
          </div>
          <div className="mt-12 md:mt-0">
            <h3 className="text-sm font-semibold text-gray-600 tracking-wider uppercase">Legal</h3>
            <ul className="mt-4 space-y-4">
              {footerNavigation.legal
                .filter((item) => !omitLinks.includes(item.href))
                .map((item) => (
                  <li key={item.name}>
                    <FooterNavLink {...item} />
                  </li>
                ))}
            </ul>
          </div>
        </div>
      </div>
      <div className="mt-12 border-t border-gray-200 py-8">
        <p className="text-base text-gray-600 xl:text-center">
          &copy; {new Date().getFullYear()} Jetstream Solutions, LLC. All rights reserved.
        </p>
      </div>
    </div>
  </footer>
);

export default Footer;

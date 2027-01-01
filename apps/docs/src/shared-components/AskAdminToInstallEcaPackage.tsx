import ecaPackageVersions from '@site/src/data/eca-package-versions.json';
import { CopyButton } from './CopyButton';
import styles from './ManagedPackageVersions.module.css';
import { getPackageInstallUrl, parseSalesforceDomain, SalesforceDomain } from './salesforce-domain';
import { useSalesforceDomainInput } from './useSalesforceDomainInput';

/** Typed here because the list is empty until the package is first released */
const ECA_PACKAGE_VERSIONS: { packageVersionId: string }[] = ecaPackageVersions;
const DOCS_URL = 'https://docs.getjetstream.app/external-client-apps';

/** The lines that tell the admin where to install: links for the org that was entered when there is one, the docs otherwise */
function getInstallLinkLines(domain: SalesforceDomain | null, packageVersionId: string | undefined): string[] {
  if (!domain || !packageVersionId) {
    return [`Install link (production and sandbox): ${DOCS_URL}`];
  }
  if (domain.isSandbox && domain.productionHost) {
    return [
      `Install link for production: ${getPackageInstallUrl(domain.productionHost, packageVersionId)}`,
      `Install link for the sandbox I use (${domain.host}): ${getPackageInstallUrl(domain.host, packageVersionId)}`,
      `Instructions: ${DOCS_URL}`,
    ];
  }
  return [`Install link: ${getPackageInstallUrl(domain.host, packageVersionId)}`, `Instructions: ${DOCS_URL}`];
}

function getMessageParagraphs(domain: SalesforceDomain | null, packageVersionId: string | undefined): string[][] {
  return [
    [
      'Hi, I would like to use Jetstream (https://getjetstream.app) with our Salesforce org. Could you install the "Jetstream External Connected Apps" package in our production org? It contains three Salesforce external client apps that Jetstream uses to connect to Salesforce. It has no code, objects, or permission sets, and it does not change any data in the org.',
    ],
    getInstallLinkLines(domain, packageVersionId),
    [
      domain?.isSandbox
        ? 'After it is installed, the apps can be managed in Setup > External Client App Manager. Installing it in production also includes it in sandboxes that are created or refreshed afterwards. A sandbox that already exists needs its own install, or a refresh.'
        : 'After it is installed, the apps can be managed in Setup > External Client App Manager. Installing it in production also includes it in sandboxes that are created or refreshed afterwards.',
    ],
  ];
}

/**
 * A request a user can send to their Salesforce admin. It carries install links for the user's own org once they
 * have entered their domain on the page, or arrived from Jetstream with it already filled in.
 */
export const AskAdminToInstallEcaPackage = () => {
  const [domainInput] = useSalesforceDomainInput();
  const parsedDomain = domainInput.trim() ? parseSalesforceDomain(domainInput) : null;
  const domain = parsedDomain?.success ? parsedDomain : null;
  const paragraphs = getMessageParagraphs(domain, ECA_PACKAGE_VERSIONS[0]?.packageVersionId);

  return (
    <>
      <blockquote>
        {paragraphs.map((lines) => (
          <p key={lines[0]}>
            {lines.map((line, i) => (
              <span key={line}>
                {i > 0 && <br />}
                {line}
              </span>
            ))}
          </p>
        ))}
      </blockquote>
      <div className={styles.messageActions}>
        <CopyButton text={paragraphs.map((lines) => lines.join('\n')).join('\n\n')} label="Copy message" />
      </div>
    </>
  );
};

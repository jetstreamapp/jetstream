// managed-package-versions.json is regenerated from the Dev Hub by apps-sfdx/scripts/sfdx/docs-package-versions.mjs on every package release
import ecaPackageVersions from '@site/src/data/eca-package-versions.json';
import packageVersions from '@site/src/data/managed-package-versions.json';
import { ReactNode, useId } from 'react';
import { CopyButton } from './CopyButton';
import styles from './ManagedPackageVersions.module.css';
import { getPackageInstallUrl, parseSalesforceDomain, SalesforceDomain } from './salesforce-domain';
import { useSalesforceDomainInput } from './useSalesforceDomainInput';

interface PackageVersion {
  version: string;
  packageVersionId: string;
  releaseDate: string;
}

const InstallLink = ({ host, packageVersionId, children }: { host: string; packageVersionId: string; children: ReactNode }) => (
  <a href={getPackageInstallUrl(host, packageVersionId)} target="_blank" rel="noopener noreferrer">
    {children}
  </a>
);

/** Links for one version: to the org the visitor entered, or to the generic logins when they have not entered one */
const InstallLinks = ({ packageVersionId, domain }: Pick<PackageVersion, 'packageVersionId'> & { domain: SalesforceDomain | null }) => {
  if (!domain) {
    return (
      <>
        <InstallLink host="login.salesforce.com" packageVersionId={packageVersionId}>
          Production
        </InstallLink>
        {' · '}
        <InstallLink host="test.salesforce.com" packageVersionId={packageVersionId}>
          Sandbox
        </InstallLink>
      </>
    );
  }
  return (
    <>
      <InstallLink host={domain.host} packageVersionId={packageVersionId}>
        {domain.isSandbox ? 'Your sandbox' : 'Your org'}
      </InstallLink>
      {domain.productionHost && (
        <>
          {' · '}
          <InstallLink host={domain.productionHost} packageVersionId={packageVersionId}>
            Production
          </InstallLink>
        </>
      )}
    </>
  );
};

/** An install link written out in full, so the admin can see which org it opens before following it */
const InstallLinkPreview = ({ heading, note, url }: { heading: ReactNode; note?: ReactNode; url: string }) => (
  <div className={styles.installLink}>
    <p className={styles.installLinkHeading}>{heading}</p>
    <div className={styles.installLinkRow}>
      <a className={styles.installLinkUrl} href={url} target="_blank" rel="noopener noreferrer">
        {url}
      </a>
      <CopyButton text={url} label="Copy link" />
    </div>
    {note && <p className={styles.installLinkNote}>{note}</p>}
  </div>
);

/**
 * Builds the install link for the org the visitor names. The generic login links open whichever org the browser
 * logs in to, which is often the wrong one for an admin with several sandboxes.
 */
const InstallLinkBuilder = ({
  latestVersion,
  domainInput,
  domain,
  error,
  onDomainInputChange,
}: {
  latestVersion: PackageVersion;
  domainInput: string;
  domain: SalesforceDomain | null;
  error: string | null;
  onDomainInputChange: (value: string) => void;
}) => {
  const inputId = useId();
  const helpId = useId();
  const errorId = useId();
  const { version, packageVersionId } = latestVersion;

  return (
    <div className={styles.builder}>
      <label className={styles.builderLabel} htmlFor={inputId}>
        Get the install link for your org
      </label>
      <p id={helpId} className={styles.builderHelp}>
        Enter your My Domain, or paste any URL from the org. The link then opens in that exact org instead of wherever your browser logs in,
        which matters when you have several sandboxes.
      </p>
      <input
        id={inputId}
        className={error ? `${styles.builderInput} ${styles.builderInputInvalid}` : styles.builderInput}
        placeholder="acme, acme--uat.sandbox, or a Salesforce URL"
        value={domainInput}
        autoComplete="off"
        spellCheck={false}
        aria-describedby={error ? `${helpId} ${errorId}` : helpId}
        aria-invalid={!!error}
        onChange={(event) => onDomainInputChange(event.target.value)}
      />
      {error && (
        <p id={errorId} className={styles.builderError}>
          {error}
        </p>
      )}
      {/* Announced as a whole, since the links replace each other as the domain is typed */}
      <div aria-live="polite">
        {domain && !domain.isSandbox && (
          <InstallLinkPreview
            heading={
              <>
                Install version {version} in <strong>{domain.host}</strong>
              </>
            }
            url={getPackageInstallUrl(domain.host, packageVersionId)}
            note="If this is your production org, sandboxes that are created or refreshed afterwards include the package."
          />
        )}
        {domain?.isSandbox && (
          <>
            <InstallLinkPreview
              heading={
                <>
                  Install version {version} in the sandbox <strong>{domain.host}</strong>
                </>
              }
              url={getPackageInstallUrl(domain.host, packageVersionId)}
            />
            {domain.productionHost && (
              <InstallLinkPreview
                heading={
                  <>
                    Or install it in production, <strong>{domain.productionHost}</strong>
                  </>
                }
                url={getPackageInstallUrl(domain.productionHost, packageVersionId)}
                note="Sandboxes that are created or refreshed afterwards include the package. A sandbox that already exists still needs its own install, or a refresh."
              />
            )}
          </>
        )}
      </div>
    </div>
  );
};

/** Released versions of a package with install links, newest first */
const PackageVersionsTable = ({ versions, emptyMessage }: { versions: PackageVersion[]; emptyMessage: string }) => {
  const [domainInput, setDomainInput] = useSalesforceDomainInput();
  const parsedDomain = domainInput.trim() ? parseSalesforceDomain(domainInput) : null;
  const domain = parsedDomain?.success ? parsedDomain : null;

  if (versions.length === 0) {
    return <p>{emptyMessage}</p>;
  }

  return (
    <>
      <InstallLinkBuilder
        latestVersion={versions[0]}
        domainInput={domainInput}
        domain={domain}
        error={parsedDomain && !parsedDomain.success ? parsedDomain.error : null}
        onDomainInputChange={setDomainInput}
      />
      <table>
        <thead>
          <tr>
            <th>Version</th>
            <th>Released</th>
            <th>Install in</th>
            <th>Package version id</th>
          </tr>
        </thead>
        <tbody>
          {versions.map(({ version, packageVersionId, releaseDate }, i) => (
            <tr key={packageVersionId}>
              <td>
                {version}
                {i === 0 && <strong> (latest)</strong>}
              </td>
              <td>{releaseDate}</td>
              <td>
                <InstallLinks packageVersionId={packageVersionId} domain={domain} />
              </td>
              <td>
                <code>{packageVersionId}</code>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
};

/** Released versions of Jetstream for Salesforce */
export const ManagedPackageVersions = () => (
  <PackageVersionsTable versions={packageVersions} emptyMessage="The package will be available here when it is released." />
);

/** Released versions of Jetstream External Connected Apps */
export const EcaPackageVersions = () => (
  <PackageVersionsTable versions={ecaPackageVersions} emptyMessage="The package will be available here when it is released." />
);

export default ManagedPackageVersions;

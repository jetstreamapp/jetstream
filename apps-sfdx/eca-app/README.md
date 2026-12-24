# Jetstream OAuth external client apps

The external client apps (ECAs) that Jetstream uses to connect to Salesforce orgs, shipped as managed packages so that
customers can install them. An ECA can only be authorized in an org where it is installed.

These are separate from the canvas app in `../canvas-app`, which has its own package.

| Directory           | Package                                | Apps                                                                         | Installed in                     |
| ------------------- | -------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------- |
| `jetstream-eca`     | Jetstream External Connected Apps      | `Jetstream`, `JetstreamDesktopApplication`, `JetstreamLoginwithSalesforce`   | Customer orgs                    |
| `jetstream-eca-dev` | Jetstream External Connected Apps - Dev | `JetstreamDevStaging` (localhost, staging and desktop callbacks in one app) | Our own development and test orgs |

All four apps are defined in the Dev Hub (`00Dam00001cYDdx`), which is the **source org**. Every subscriber org references the
apps there, so they must never be deleted from it.

## What is and is not in source control

| Metadata                                                 | Where it lives                                         |
| -------------------------------------------------------- | ------------------------------------------------------ |
| `ExternalClientApplication` (`.eca`)                     | Here, packaged                                         |
| `ExtlClntAppOauthSettings` (`.ecaOauth`), scopes         | Here, packaged                                         |
| `ExtlClntAppGlobalOauthSettings`, key, secret, callbacks | Source org only. Blocked by `.forceignore`, never commit |
| PKCE, refresh token rotation, secret requirements        | Source org only (part of the global settings)          |
| Idle refresh token limit, refresh token IP allowlist     | Source org Setup only, no metadata                     |
| Permitted users, IP relaxation, refresh token policy     | Each subscriber org                                    |

Changing a callback URL or a security control is done in the source org and applies to every subscriber at once, with no new
package version. Changing a scope or a label needs a new package version that subscribers install.

## One-time setup

Run from `apps-sfdx/`. Each command registers a package in the Dev Hub and writes its name, version and alias into
`sfdx-project.json`.

```bash
sf package create --name "Jetstream External Connected Apps" --package-type Managed --path eca-app/jetstream-eca \
  --description "External client apps used to connect Salesforce orgs to Jetstream."

sf package create --name "Jetstream External Connected Apps - Dev" --package-type Managed --path eca-app/jetstream-eca-dev \
  --description "Internal: external client app for Jetstream development and staging."
```

After they run, keep `"default": true` on the canvas package entry only.

## Creating a version

Releases go through the same workflow as the canvas package. Run `pnpm release:salesforce` and choose the `eca` package, or
dispatch `sfdx-release.yml` with `package` set to `eca`. It bumps the version in `sfdx-project.json`, creates the package
version, optionally promotes it, updates `apps/docs/src/data/eca-package-versions.json` and tags `salesforce-eca-vX.Y.Z`
(the canvas package is tagged `salesforce-vX.Y.Z`).

The `Jetstream External Connected Apps - Dev` package is internal and is not a release target. Create and install its versions by
hand:

```bash
sf package version create --package "Jetstream External Connected Apps - Dev" --installation-key-bypass --wait 30
```

Things that differ from the canvas release:

- There is no Apex in these packages, so `--code-coverage` is not passed.
- **Installation key: undecided.** The workflow currently creates ECA versions with `--installation-key-bypass` (no key). To require
  a key, set `installationKey: 'required'` for `eca` in `RELEASE_PACKAGES` in `scripts/sfdx/release.mjs`; it then uses the same
  `SFDX_INSTALLATION_PASSWORD` secret as the canvas package.
- A bump is applied to the version already in `sfdx-project.json` (`0.1.0.NEXT` becomes `0.1.1` on a patch bump), so for the very
  first release choose the bump that lands on the version you want, or edit `versionNumber` first.
- Once the first version is promoted, add `"ancestorVersion": "HIGHEST"` to the `eca-app/jetstream-eca` entry, as the canvas
  package has, so later versions are created as upgrades.

To refresh the docs list without releasing: `node scripts/sfdx/docs-package-versions.mjs eca` (needs a Dev Hub login). While there
is no released version the file is `[]`.

To try the release script without touching Salesforce or git, set `DRY_RUN=true` (it still rewrites the version fields in
`sfdx-project.json`, so revert them afterwards):

```bash
DRY_RUN=true BUMP=patch PROMOTE=false PACKAGE=eca node scripts/sfdx/release.mjs
```

## Updating the files

Retrieve from the source org rather than editing by hand, so the `orgScopedExternalApp` and `oauthLink` ids stay correct:

```bash
sf project retrieve start --target-org <dev-hub-alias> \
  --metadata ExternalClientApplication:Jetstream \
  --metadata ExtlClntAppOauthSettings:Jetstream_oauth \
  --output-dir eca-app/jetstream-eca
```

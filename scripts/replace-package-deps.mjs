import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

/**
 * Used by the Dockerfile, after the build: narrows the root package.json to what the API needs at runtime.
 *
 * Any failure must stop the image build. Continuing would ship every root dependency.
 */

/** Not imported by the API bundle, but `pnpm db:migrate` and `pnpm db:seed` run in the image (docker-compose.yml). */
const DATABASE_TOOLS = ['prisma', 'tsx'];

const require = createRequire(import.meta.url);
const rootPackageJsonPath = path.resolve('package.json');
const apiPackageJsonPath = path.resolve('dist/apps/api/package.json');

const rootPackageJson = JSON.parse(readFileSync(rootPackageJsonPath, 'utf-8'));
const { dependencies: apiDependencies } = JSON.parse(readFileSync(apiPackageJsonPath, 'utf-8'));

if (!apiDependencies || Object.keys(apiDependencies).length === 0) {
  throw new Error(`No dependencies found in ${apiPackageJsonPath}`);
}

// Pin to the installed (lockfile) version, like the versions Nx writes for the API
const databaseTools = Object.fromEntries(DATABASE_TOOLS.map((name) => [name, require(`${name}/package.json`).version]));

rootPackageJson.dependencies = { ...apiDependencies, ...databaseTools };
rootPackageJson.devDependencies = {};

writeFileSync(rootPackageJsonPath, JSON.stringify(rootPackageJson, null, 2), 'utf-8');
console.log('Dependencies successfully replaced in package.json');

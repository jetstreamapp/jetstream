import { RestOrgClient } from '@jetstream/data-migration-engine';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The only orgs these scripts may write to. Both are disposable sandboxes. */
export const WRITE_ALLOW_LIST = ['ent1.full', 'ent1.partial'];

function sf(args: string[]) {
  const output = execFileSync('sf', [...args, '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 26 });
  return JSON.parse(output.slice(output.indexOf('{'))).result;
}

/** The token is read in-process and never printed or written anywhere */
function getAccessToken(alias: string): string {
  try {
    const result = sf(['org', 'auth', 'show-access-token', '--target-org', alias, '--no-prompt']);
    const token = typeof result === 'string' ? result : (result?.accessToken ?? result?.token);
    if (token && !/redacted/i.test(token)) {
      return token;
    }
  } catch {
    // fall through to the local file
  }
  const file = join(process.cwd(), 'tmp', 'demo-org.md');
  if (existsSync(file)) {
    const line = readFileSync(file, 'utf8')
      .split('\n')
      .find((text) => text.startsWith(`${alias}=`));
    if (line) {
      return line.slice(alias.length + 1).trim();
    }
  }
  throw new Error(`No access token available for ${alias}`);
}

export async function getOrgClient(alias: string, { write = false } = {}): Promise<RestOrgClient> {
  if (write && !WRITE_ALLOW_LIST.includes(alias)) {
    throw new Error(`Refusing to write to ${alias}: it is not on the allow-list (${WRITE_ALLOW_LIST.join(', ')})`);
  }
  const { instanceUrl, apiVersion } = sf(['org', 'display', '--target-org', alias]);
  const client = new RestOrgClient({
    instanceUrl,
    apiVersion,
    label: alias,
    accessToken: getAccessToken(alias),
    refreshAccessToken: async () => getAccessToken(alias),
  });
  if (write && !(await client.info()).isSandbox) {
    throw new Error(`Refusing to write to ${alias}: it is not a sandbox`);
  }
  return client;
}

export function parseArgs(argv = process.argv.slice(2)) {
  const flags: Record<string, string> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const next = argv[i + 1];
      flags[argv[i].slice(2)] = next && !next.startsWith('--') ? argv[++i] : 'true';
    } else {
      positional.push(argv[i]);
    }
  }
  return { flags, positional };
}

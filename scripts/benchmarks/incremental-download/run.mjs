#!/usr/bin/env node
/**
 * Incremental vs buffered download benchmark in headless Chromium.
 *
 *   node scripts/benchmarks/incremental-download/run.mjs                      every shape/size in both modes
 *   node scripts/benchmarks/incremental-download/run.mjs --modes buffered     baseline only
 *   node scripts/benchmarks/incremental-download/run.mjs --formats json,xlsx  default is every format
 *   node scripts/benchmarks/incremental-download/run.mjs --sizes 50000 --check  quick run that also compares the bytes
 *   node scripts/benchmarks/incremental-download/run.mjs --heap               adds the live heap column (skews timings)
 */
import { chromium } from '@playwright/test';
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const directory = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(directory, '../../..');
const origin = 'http://localhost:4999';

const { values } = parseArgs({
  options: {
    modes: { type: 'string', default: 'buffered,incremental' },
    sizes: { type: 'string', default: '50000,500000' },
    shapes: { type: 'string', default: 'narrow,wide' },
    formats: { type: 'string', default: 'csv,json,xlsx' },
    check: { type: 'boolean', default: false },
    heap: { type: 'boolean', default: false },
  },
});

const bundle = await build({
  entryPoints: [join(directory, 'harness.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  minify: true,
  outdir: 'out',
  tsconfig: join(repoRoot, 'tsconfig.base.json'),
  absWorkingDir: repoRoot,
  define: { 'process.env.NODE_ENV': '"production"', global: 'globalThis' },
  loader: { '.svg': 'empty', '.png': 'empty', '.css': 'empty' },
  logLevel: 'error',
});
const script = bundle.outputFiles.find(({ path }) => path.endsWith('.js')).text;

/** Resident memory of every process in the browser - Blob contents live outside the page's JavaScript heap */
async function getBrowserMemory(session) {
  const { processInfo } = await session.send('SystemInfo.getProcessInfo');
  const output = execFileSync('ps', ['-o', 'rss=', '-p', processInfo.map(({ id }) => id).join(',')]).toString();
  return output
    .trim()
    .split('\n')
    .reduce((total, rss) => total + Number(rss) * 1024, 0);
}

async function runCase(options) {
  const browser = await chromium.launch({ args: ['--js-flags=--expose-gc', '--enable-precise-memory-info'] });
  try {
    const session = await browser.newBrowserCDPSession();
    const page = await browser.newPage();
    await page.route(`${origin}/**`, (route) =>
      route.request().url().endsWith('.js')
        ? route.fulfill({ contentType: 'text/javascript', body: script })
        : route.fulfill({ contentType: 'text/html', body: '<!DOCTYPE html><script type="module" src="/harness.js"></script>' }),
    );
    page.on('pageerror', (error) => console.error(error.message));
    await page.goto(origin);
    await page.waitForFunction(() => 'runBenchmark' in window);

    await page.evaluate((benchmarkOptions) => window.loadGrid(benchmarkOptions), options);
    await page.evaluate(() => window.gc());
    const baseline = await getBrowserMemory(session);
    let peak = baseline;
    let isRunning = true;
    const sampling = (async () => {
      while (isRunning) {
        peak = Math.max(peak, await getBrowserMemory(session));
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    })();

    let result;
    try {
      result = await page.evaluate((benchmarkOptions) => window.runBenchmark(benchmarkOptions), options);
    } finally {
      isRunning = false;
      await sampling;
    }
    const hash = values.check ? await page.evaluate(() => window.hashLastFile()) : null;
    return { ...result, peakAboveBaseline: peak - baseline, hash };
  } finally {
    await browser.close();
  }
}

const megabytes = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const seconds = (milliseconds) => `${(milliseconds / 1000).toFixed(2)} s`;
let hasMismatch = false;

console.log(
  `| format | shape | records | mode | peak memory above grid | first write | completion | bytes | requests | worst stall | long tasks |${values.heap ? ' max live heap |' : ''}`,
);
console.log(`|---|---|---|---|---|---|---|---|---|---|---|${values.heap ? '---|' : ''}`);
for (const [format, shape] of values.formats.split(',').flatMap((format) => values.shapes.split(',').map((shape) => [format, shape]))) {
  for (const total of values.sizes.split(',').map(Number)) {
    const hashes = new Set();
    for (const mode of values.modes.split(',')) {
      try {
        const result = await runCase({ format, shape, total, mode, sampleHeap: values.heap });
        hashes.add(result.hash);
        console.log(
          `| ${format} | ${shape} | ${total} | ${mode} | ${megabytes(result.peakAboveBaseline)} | ${seconds(result.firstWriteMs)} | ${seconds(result.completionMs)} | ${result.bytes} | ${result.requestCount} | ${Math.round(result.maxFrameGapMs)} ms | ${Math.round(result.longTaskMs)} ms |${values.heap ? ` ${megabytes(result.maxLiveHeap)} |` : ''}`,
        );
      } catch (ex) {
        console.log(`| ${format} | ${shape} | ${total} | ${mode} | failed: ${ex.message.split('\n')[0]} |`);
        hasMismatch = true;
      }
    }
    if (values.check && hashes.size !== 1) {
      console.log(`CONTENT MISMATCH between modes for ${format} ${shape} ${total}`);
      hasMismatch = true;
    }
  }
}
process.exit(hasMismatch ? 1 : 0);

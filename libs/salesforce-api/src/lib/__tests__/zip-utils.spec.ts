/**
 * Backpressure coverage for StreamingZip: a producer that fills the output queue must wait for the
 * consumer to read before it can append more, and must be released when the consumer goes away.
 */
import { describe, expect, it } from 'vitest';
import { StreamingZip, ZIP_OUTPUT_HIGH_WATER_MARK_BYTES, ZipUtils } from '../zip-utils';

const nextMacrotask = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Track whether a promise has settled without awaiting it */
const trackSettled = (promise: Promise<unknown>) => {
  const state = { settled: false };
  promise.then(
    () => (state.settled = true),
    () => (state.settled = true),
  );
  return state;
};

describe('StreamingZip backpressure', () => {
  it('pauses appendData until the consumer drains the queue', async () => {
    const zip = new StreamingZip();
    const reader = zip.outputStream.getReader();
    await zip.startFile('file.bin');

    // A chunk the size of the high water mark fills the queue on its own
    const appendState = trackSettled(zip.appendData(new Uint8Array(ZIP_OUTPUT_HIGH_WATER_MARK_BYTES)));
    await nextMacrotask();
    expect(appendState.settled).toBe(false);

    // Reading the header and then the chunk drains the queue, which releases the producer
    await reader.read();
    await reader.read();
    await nextMacrotask();
    expect(appendState.settled).toBe(true);

    reader.releaseLock();
  });

  it('does not pause appendData while the queue is below the high water mark', async () => {
    const zip = new StreamingZip();
    zip.outputStream.getReader();
    await zip.startFile('file.bin');

    const appendState = trackSettled(zip.appendData(new Uint8Array(ZIP_OUTPUT_HIGH_WATER_MARK_BYTES / 4)));
    await nextMacrotask();
    expect(appendState.settled).toBe(true);
  });

  it('releases a paused producer when the consumer cancels the stream', async () => {
    const zip = new StreamingZip();
    const reader = zip.outputStream.getReader();
    await zip.startFile('file.bin');

    const appendState = trackSettled(zip.appendData(new Uint8Array(ZIP_OUTPUT_HIGH_WATER_MARK_BYTES)));
    await nextMacrotask();
    expect(appendState.settled).toBe(false);

    await reader.cancel();
    await nextMacrotask();
    expect(appendState.settled).toBe(true);
    expect(zip.isAborted()).toBe(true);
  });
});

describe('ZipUtils.calculateZipSize', () => {
  const FILE_NAMES = ['plain.txt', 'résumé.pdf', '日本語.pdf', 'party 🎉.png'];

  it.each([{ useZip64: false }, { useZip64: true }])(
    'matches the bytes written for non-ASCII file names (useZip64=$useZip64)',
    async ({ useZip64 }) => {
      const content = new Uint8Array([1, 2, 3, 4, 5]);
      const zip = new StreamingZip(useZip64);
      const zipBytes = new Response(zip.outputStream).arrayBuffer();
      for (const fileName of FILE_NAMES) {
        await zip.startFile(fileName);
        await zip.appendData(content);
        await zip.endFile();
      }
      await zip.finish();

      const calculatedSize = ZipUtils.calculateZipSize(
        FILE_NAMES.map((name) => ({ name, size: content.length })),
        useZip64,
      );
      expect(calculatedSize).toBe(BigInt((await zipBytes).byteLength));
    },
  );
});

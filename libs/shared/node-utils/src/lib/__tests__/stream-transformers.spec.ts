import { PassThrough } from 'stream';
import { StripBlobFilename } from '../stream-transformers';

describe('StripBlobFilename', () => {
  it('removes filename="blob" from the collection part', () => {
    const input = [
      '------boundary123\r\n',
      'Content-Disposition: form-data; name="collection"; filename="blob"\r\n',
      'Content-Type: application/json\r\n',
      '\r\n',
      '{"allOrNone":false,"records":[]}\r\n',
      '------boundary123\r\n',
      'Content-Disposition: form-data; name="binaryPart1"; filename="file.pdf"\r\n',
      'Content-Type: application/pdf\r\n',
      '\r\n',
      '%PDF-1.4 ...binary...\r\n',
      '------boundary123--\r\n',
    ].join('');

    const expected = input.replace('name="collection"; filename="blob"', 'name="collection"');

    const transformer = new StripBlobFilename();
    const passthrough = new PassThrough();

    let output = '';
    transformer.on('data', (chunk) => {
      output += chunk.toString('latin1');
    });

    return new Promise<void>((resolve, reject) => {
      transformer.on('end', () => {
        try {
          expect(output).toBe(expected);
          resolve();
        } catch (err) {
          reject(err);
        }
      });

      transformer.on('error', reject);

      passthrough.pipe(transformer);
      passthrough.end(Buffer.from(input, 'latin1'));
    });
  });

  it('passes through unchanged when no blob filename present', () => {
    const input = [
      '------boundary123\r\n',
      'Content-Disposition: form-data; name="collection"\r\n',
      'Content-Type: application/json\r\n',
      '\r\n',
      '{"allOrNone":false}\r\n',
      '------boundary123--\r\n',
    ].join('');

    const transformer = new StripBlobFilename();
    const passthrough = new PassThrough();

    let output = '';
    transformer.on('data', (chunk) => {
      output += chunk.toString('latin1');
    });

    return new Promise<void>((resolve, reject) => {
      transformer.on('end', () => {
        try {
          expect(output).toBe(input);
          resolve();
        } catch (err) {
          reject(err);
        }
      });

      transformer.on('error', reject);

      passthrough.pipe(transformer);
      passthrough.end(Buffer.from(input, 'latin1'));
    });
  });

  it('rewrites header when the \\r\\n\\r\\n delimiter is split across chunk boundaries (1-byte chunks)', async () => {
    const input = [
      '------boundary123\r\n',
      'Content-Disposition: form-data; name="collection"; filename="blob"\r\n',
      'Content-Type: application/json\r\n',
      '\r\n',
      '{"allOrNone":false}\r\n',
      '------boundary123--\r\n',
    ].join('');
    const expected = input.replace('name="collection"; filename="blob"', 'name="collection"');

    const transformer = new StripBlobFilename();
    const chunks: Buffer[] = [];
    transformer.on('data', (chunk: Buffer) => chunks.push(chunk));

    const done = new Promise<void>((resolve, reject) => {
      transformer.on('end', resolve);
      transformer.on('error', reject);
    });

    const inputBuf = Buffer.from(input, 'latin1');
    for (let i = 0; i < inputBuf.length; i++) {
      transformer.write(inputBuf.subarray(i, i + 1));
    }
    transformer.end();

    await done;
    expect(Buffer.concat(chunks).toString('latin1')).toBe(expected);
  });

  it.each([1, 2, 3])('rewrites header when \\r\\n\\r\\n is split at byte offset %i', async (splitOffset) => {
    const header = '------boundary123\r\nContent-Disposition: form-data; name="collection"; filename="blob"';
    const delimiter = '\r\n\r\n';
    const body = '{"ok":true}\r\n------boundary123--\r\n';
    const full = header + delimiter + body;
    const expected = full.replace('name="collection"; filename="blob"', 'name="collection"');

    const transformer = new StripBlobFilename();
    const chunks: Buffer[] = [];
    transformer.on('data', (chunk: Buffer) => chunks.push(chunk));

    const done = new Promise<void>((resolve, reject) => {
      transformer.on('end', resolve);
      transformer.on('error', reject);
    });

    const cutIndex = header.length + splitOffset;
    transformer.write(Buffer.from(full.slice(0, cutIndex), 'latin1'));
    transformer.write(Buffer.from(full.slice(cutIndex), 'latin1'));
    transformer.end();

    await done;
    expect(Buffer.concat(chunks).toString('latin1')).toBe(expected);
  });

  it('bounds memory and passes through unchanged when stream exceeds 64KB without \\r\\n\\r\\n', async () => {
    const transformer = new StripBlobFilename();
    const received: Buffer[] = [];
    transformer.on('data', (chunk: Buffer) => received.push(chunk));

    const done = new Promise<void>((resolve, reject) => {
      transformer.on('end', resolve);
      transformer.on('error', reject);
    });

    // Write 100 KB of 4 KB chunks with no \r\n\r\n terminator
    const chunkSize = 4 * 1024;
    const totalChunks = 25;
    const expectedChunks: Buffer[] = [];

    for (let i = 0; i < totalChunks; i++) {
      const chunk = Buffer.alloc(chunkSize, 0x41 + (i % 26));
      expectedChunks.push(chunk);
      transformer.write(chunk);
    }

    // Must have already flushed once past 64 KB — not waiting for end()
    expect(received.length).toBeGreaterThan(0);

    // Subsequent chunks pass straight through unchanged, even if they contain the pattern
    const tail = Buffer.from('name="collection"; filename="blob"\r\n\r\ntail', 'latin1');
    expectedChunks.push(tail);
    transformer.end(tail);

    await done;
    expect(Buffer.concat(received).equals(Buffer.concat(expectedChunks))).toBe(true);
  });

  it('flushes buffered chunks on end when a short stream has no \\r\\n\\r\\n delimiter', async () => {
    const transformer = new StripBlobFilename();
    const chunks: Buffer[] = [];
    transformer.on('data', (chunk: Buffer) => chunks.push(chunk));

    const done = new Promise<void>((resolve, reject) => {
      transformer.on('end', resolve);
      transformer.on('error', reject);
    });

    transformer.write(Buffer.from('partial header ', 'latin1'));
    transformer.write(Buffer.from('without terminator', 'latin1'));
    transformer.end();

    await done;
    expect(Buffer.concat(chunks).toString('latin1')).toBe('partial header without terminator');
  });

  it.each([0, 1, 2, 3, 4])('handles %i delimiter bytes in the first chunk at the header limit', async (split) => {
    const header = 'name="collection"; filename="blob"';
    const delimiter = '\r\n\r\n';
    for (const extra of ['', 'x']) {
      const transformer = new StripBlobFilename({ maxHeaderBytes: header.length });
      transformer.write(header + extra + delimiter.slice(0, split));
      transformer.end(delimiter.slice(split) + 'body');
      const chunks: Buffer[] = [];
      for await (const chunk of transformer) {
        chunks.push(chunk);
      }
      expect(Buffer.concat(chunks).toString()).toBe((extra ? header + extra : 'name="collection"') + delimiter + 'body');
    }
  });

  it('rewrites header even when the first chunk is larger than maxHeaderBytes if delimiter is within the cap', async () => {
    const header = '------b\r\nContent-Disposition: form-data; name="collection"; filename="blob"\r\n\r\n';
    const largeBody = 'x'.repeat(80 * 1024);
    const input = header + largeBody;
    const expected = input.replace('name="collection"; filename="blob"', 'name="collection"');

    const transformer = new StripBlobFilename({ maxHeaderBytes: 1024 });
    const chunks: Buffer[] = [];
    transformer.on('data', (chunk: Buffer) => chunks.push(chunk));

    const done = new Promise<void>((resolve, reject) => {
      transformer.on('end', resolve);
      transformer.on('error', reject);
    });

    transformer.end(Buffer.from(input, 'latin1'));
    await done;
    expect(Buffer.concat(chunks).toString('latin1')).toBe(expected);
  });
});

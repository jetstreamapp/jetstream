import { Transform, TransformCallback, TransformOptions } from 'node:stream';

export interface StripBlobFilenameOptions extends TransformOptions {
  /** Maximum bytes before the first multipart header terminator (\r\n\r\n). */
  maxHeaderBytes?: number;
}

const DEFAULT_MAX_HEADER_BYTES = 64 * 1024;
const HEADER_TERMINATOR = Buffer.from('\r\n\r\n', 'latin1');
const TAIL_BYTES = HEADER_TERMINATOR.length - 1;

/**
 * Browsers add filename="blob" to json multipart form data parts, but Salesforce chokes on it.
 * This transform strips that out of the multipart headers.
 * Only the very first part will have this, so we can stop processing after that.
 */
export class StripBlobFilename extends Transform {
  private _replaced = false;
  private readonly _replacementText = /name="collection"; filename="blob"/;
  private readonly _maxHeaderBytes: number;
  private _chunks: Buffer[] = [];
  private _bufferedBytes = 0;
  private _tail: Buffer = Buffer.alloc(0);

  constructor(options: StripBlobFilenameOptions = {}) {
    const { maxHeaderBytes = DEFAULT_MAX_HEADER_BYTES, ...transformOptions } = options;
    super(transformOptions);
    this._maxHeaderBytes = maxHeaderBytes;
  }

  private _flushBufferedUnchanged() {
    for (const bufferedChunk of this._chunks) {
      this.push(bufferedChunk);
    }
    this._chunks = [];
    this._bufferedBytes = 0;
    this._tail = Buffer.alloc(0);
  }

  _transform(chunk: Buffer, encoding: BufferEncoding, callback: TransformCallback) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);

    if (this._replaced) {
      this.push(buf);
      return callback();
    }

    if (buf.length === 0) {
      return callback();
    }

    // Search only across the previous tail (<= 3 bytes) + new chunk so scanning is O(n) total
    let splitIndex = -1;
    if (this._tail.length > 0) {
      const boundary = Buffer.concat([this._tail, buf.subarray(0, TAIL_BYTES)]);
      const boundaryIndex = boundary.indexOf(HEADER_TERMINATOR);
      if (boundaryIndex !== -1) {
        splitIndex = this._bufferedBytes - this._tail.length + boundaryIndex;
      }
    }
    if (splitIndex === -1) {
      const inChunkIndex = buf.indexOf(HEADER_TERMINATOR);
      if (inChunkIndex !== -1) {
        splitIndex = this._bufferedBytes + inChunkIndex;
      }
    }

    if (splitIndex !== -1 && splitIndex <= this._maxHeaderBytes) {
      // Concat only the bounded header bytes once
      let headerBuf: Buffer;
      if (splitIndex <= this._bufferedBytes) {
        headerBuf = Buffer.concat(this._chunks).subarray(0, splitIndex);
      } else if (this._chunks.length === 0) {
        headerBuf = buf.subarray(0, splitIndex);
      } else {
        headerBuf = Buffer.concat([...this._chunks, buf.subarray(0, splitIndex - this._bufferedBytes)]);
      }

      const rewritten = headerBuf.toString('latin1').replace(this._replacementText, 'name="collection"');
      if (rewritten.length > 0) {
        this.push(Buffer.from(rewritten, 'latin1'));
      }
      this.push(HEADER_TERMINATOR);

      const restOffsetInBuf = splitIndex + HEADER_TERMINATOR.length - this._bufferedBytes;
      const rest = buf.subarray(restOffsetInBuf);
      if (rest.length > 0) {
        this.push(rest);
      }

      this._replaced = true;
      this._chunks = [];
      this._bufferedBytes = 0;
      this._tail = Buffer.alloc(0);
      return callback();
    }

    this._chunks.push(buf);
    this._bufferedBytes += buf.length;

    // The last few bytes may be the start of a terminator at exactly the header limit.
    if (this._bufferedBytes > this._maxHeaderBytes + TAIL_BYTES) {
      this._flushBufferedUnchanged();
      this._replaced = true;
      return callback();
    }

    if (buf.length >= TAIL_BYTES) {
      this._tail = buf.subarray(buf.length - TAIL_BYTES);
    } else {
      const combined = Buffer.concat([this._tail, buf]);
      this._tail = combined.subarray(Math.max(0, combined.length - TAIL_BYTES));
    }

    callback();
  }

  _flush(callback: TransformCallback) {
    if (this._chunks.length > 0) {
      this._flushBufferedUnchanged();
    }
    callback();
  }
}

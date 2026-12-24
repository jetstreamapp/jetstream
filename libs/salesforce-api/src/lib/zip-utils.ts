// Web-compatible streaming zip implementation
class Crc32 {
  private crc: number;
  private table: Int32Array;

  constructor() {
    this.crc = -1;
    this.table = new Int32Array([
      0x00000000, 0x77073096, 0xee0e612c, 0x990951ba, 0x076dc419, 0x706af48f, 0xe963a535, 0x9e6495a3, 0x0edb8832, 0x79dcb8a4, 0xe0d5e91e,
      0x97d2d988, 0x09b64c2b, 0x7eb17cbd, 0xe7b82d07, 0x90bf1d91, 0x1db71064, 0x6ab020f2, 0xf3b97148, 0x84be41de, 0x1adad47d, 0x6ddde4eb,
      0xf4d4b551, 0x83d385c7, 0x136c9856, 0x646ba8c0, 0xfd62f97a, 0x8a65c9ec, 0x14015c4f, 0x63066cd9, 0xfa0f3d63, 0x8d080df5, 0x3b6e20c8,
      0x4c69105e, 0xd56041e4, 0xa2677172, 0x3c03e4d1, 0x4b04d447, 0xd20d85fd, 0xa50ab56b, 0x35b5a8fa, 0x42b2986c, 0xdbbbc9d6, 0xacbcf940,
      0x32d86ce3, 0x45df5c75, 0xdcd60dcf, 0xabd13d59, 0x26d930ac, 0x51de003a, 0xc8d75180, 0xbfd06116, 0x21b4f4b5, 0x56b3c423, 0xcfba9599,
      0xb8bda50f, 0x2802b89e, 0x5f058808, 0xc60cd9b2, 0xb10be924, 0x2f6f7c87, 0x58684c11, 0xc1611dab, 0xb6662d3d, 0x76dc4190, 0x01db7106,
      0x98d220bc, 0xefd5102a, 0x71b18589, 0x06b6b51f, 0x9fbfe4a5, 0xe8b8d433, 0x7807c9a2, 0x0f00f934, 0x9609a88e, 0xe10e9818, 0x7f6a0dbb,
      0x086d3d2d, 0x91646c97, 0xe6635c01, 0x6b6b51f4, 0x1c6c6162, 0x856530d8, 0xf262004e, 0x6c0695ed, 0x1b01a57b, 0x8208f4c1, 0xf50fc457,
      0x65b0d9c6, 0x12b7e950, 0x8bbeb8ea, 0xfcb9887c, 0x62dd1ddf, 0x15da2d49, 0x8cd37cf3, 0xfbd44c65, 0x4db26158, 0x3ab551ce, 0xa3bc0074,
      0xd4bb30e2, 0x4adfa541, 0x3dd895d7, 0xa4d1c46d, 0xd3d6f4fb, 0x4369e96a, 0x346ed9fc, 0xad678846, 0xda60b8d0, 0x44042d73, 0x33031de5,
      0xaa0a4c5f, 0xdd0d7cc9, 0x5005713c, 0x270241aa, 0xbe0b1010, 0xc90c2086, 0x5768b525, 0x206f85b3, 0xb966d409, 0xce61e49f, 0x5edef90e,
      0x29d9c998, 0xb0d09822, 0xc7d7a8b4, 0x59b33d17, 0x2eb40d81, 0xb7bd5c3b, 0xc0ba6cad, 0xedb88320, 0x9abfb3b6, 0x03b6e20c, 0x74b1d29a,
      0xead54739, 0x9dd277af, 0x04db2615, 0x73dc1683, 0xe3630b12, 0x94643b84, 0x0d6d6a3e, 0x7a6a5aa8, 0xe40ecf0b, 0x9309ff9d, 0x0a00ae27,
      0x7d079eb1, 0xf00f9344, 0x8708a3d2, 0x1e01f268, 0x6906c2fe, 0xf762575d, 0x806567cb, 0x196c3671, 0x6e6b06e7, 0xfed41b76, 0x89d32be0,
      0x10da7a5a, 0x67dd4acc, 0xf9b9df6f, 0x8ebeeff9, 0x17b7be43, 0x60b08ed5, 0xd6d6a3e8, 0xa1d1937e, 0x38d8c2c4, 0x4fdff252, 0xd1bb67f1,
      0xa6bc5767, 0x3fb506dd, 0x48b2364b, 0xd80d2bda, 0xaf0a1b4c, 0x36034af6, 0x41047a60, 0xdf60efc3, 0xa867df55, 0x316e8eef, 0x4669be79,
      0xcb61b38c, 0xbc66831a, 0x256fd2a0, 0x5268e236, 0xcc0c7795, 0xbb0b4703, 0x220216b9, 0x5505262f, 0xc5ba3bbe, 0xb2bd0b28, 0x2bb45a92,
      0x5cb36a04, 0xc2d7ffa7, 0xb5d0cf31, 0x2cd99e8b, 0x5bdeae1d, 0x9b64c2b0, 0xec63f226, 0x756aa39c, 0x026d930a, 0x9c0906a9, 0xeb0e363f,
      0x72076785, 0x05005713, 0x95bf4a82, 0xe2b87a14, 0x7bb12bae, 0x0cb61b38, 0x92d28e9b, 0xe5d5be0d, 0x7cdcefb7, 0x0bdbdf21, 0x86d3d2d4,
      0xf1d4e242, 0x68ddb3f8, 0x1fda836e, 0x81be16cd, 0xf6b9265b, 0x6fb077e1, 0x18b74777, 0x88085ae6, 0xff0f6a70, 0x66063bca, 0x11010b5c,
      0x8f659eff, 0xf862ae69, 0x616bffd3, 0x166ccf45, 0xa00ae278, 0xd70dd2ee, 0x4e048354, 0x3903b3c2, 0xa7672661, 0xd06016f7, 0x4969474d,
      0x3e6e77db, 0xaed16a4a, 0xd9d65adc, 0x40df0b66, 0x37d83bf0, 0xa9bcae53, 0xdebb9ec5, 0x47b2cf7f, 0x30b5ffe9, 0xbdbdf21c, 0xcabac28a,
      0x53b39330, 0x24b4a3a6, 0xbad03605, 0xcdd70693, 0x54de5729, 0x23d967bf, 0xb3667a2e, 0xc4614ab8, 0x5d681b02, 0x2a6f2b94, 0xb40bbe37,
      0xc30c8ea1, 0x5a05df1b, 0x2d02ef8d,
    ]);
  }

  append(data: Uint8Array): void {
    for (let offset = 0; offset < data.length; offset++) {
      this.crc = (this.crc >>> 8) ^ this.table[(this.crc ^ data[offset]) & 0xff];
    }
  }

  get(): number {
    return (this.crc ^ -1) >>> 0;
  }
}

const LITTLE_ENDIAN = true;

export class ZipUtils {
  static createByteArray(data: Array<{ data: number | bigint | Uint8Array | number[]; size?: number }>): Uint8Array {
    const size = data.reduce((acc, value) => {
      return acc + (value.size ? value.size : (value.data as Uint8Array).length);
    }, 0);
    const array = new Uint8Array(size);
    const dataView = new DataView(array.buffer);

    let i = 0;
    data.forEach((entry) => {
      if ((entry.data as Uint8Array).length !== undefined) {
        array.set(entry.data as Uint8Array, i);
        i += (entry.data as Uint8Array).length;
      } else {
        const numericData = entry.data as number | bigint;
        switch (entry.size) {
          case 1:
            dataView.setInt8(i, Number(numericData));
            break;
          case 2:
            dataView.setInt16(i, Number(numericData), LITTLE_ENDIAN);
            break;
          case 4:
            dataView.setInt32(i, Number(numericData), LITTLE_ENDIAN);
            break;
          case 8:
            dataView.setBigInt64(i, typeof numericData === 'bigint' ? numericData : BigInt(numericData), LITTLE_ENDIAN);
            break;
          default:
            throw new Error(`No handler defined for data size ${entry.size}`);
        }
        i += entry.size as number;
      }
    });
    return array;
  }

  static getTimeStruct(date: Date): number {
    return (((date.getHours() << 6) | date.getMinutes()) << 5) | (date.getSeconds() / 2);
  }

  static getDateStruct(date: Date): number {
    return ((((date.getFullYear() - 1980) << 4) | (date.getMonth() + 1)) << 5) | date.getDate();
  }

  /**
   * Calculate the total size of a zip file given the files to be included
   * This allows us to set Content-Length header for proper download progress
   */
  static calculateZipSize(files: Array<{ name: string; size: number }>, useZip64 = false): bigint {
    const textEncoder = new TextEncoder();
    const localHeaderSize = 30 + (useZip64 ? 32 : 0);
    const dataDescriptorSize = useZip64 ? 20 : 12;
    const centralDirectoryHeaderSize = 46 + (useZip64 ? 32 : 0);
    const endOfCentralDirectorySize = BigInt(22);
    const zip64EndOfCentralDirectoryRecordSize = BigInt(56);
    const zip64EndOfCentralDirectoryLocatorSize = BigInt(20);

    let totalSize = files.reduce((acc, file) => {
      // Names are written as UTF-8, once in the local header and once in the central directory
      const nameSize = textEncoder.encode(file.name).length;
      return acc + BigInt(file.size) + BigInt(localHeaderSize + dataDescriptorSize + centralDirectoryHeaderSize + nameSize * 2);
    }, BigInt(0));

    totalSize += endOfCentralDirectorySize;

    if (useZip64) {
      totalSize += zip64EndOfCentralDirectoryRecordSize;
      totalSize += zip64EndOfCentralDirectoryLocatorSize;
    }

    return totalSize;
  }
}

interface FileRecord {
  name: string;
  sizeBig: bigint;
  crc: Crc32;
  done: boolean;
  date: Date;
  headerOffsetBig: bigint;
}

/**
 * How many bytes the output stream may hold before the producer is paused. Upstream chunks are
 * typically 16-64 KB, so this keeps a handful of chunks ready for the consumer while bounding how much
 * of a file can accumulate in memory when the client reads slowly.
 */
export const ZIP_OUTPUT_HIGH_WATER_MARK_BYTES = 1024 * 1024;

export class StreamingZip {
  private zip64: boolean;
  private fileRecord: FileRecord[] = [];
  private finished = false;
  private byteCounterBig = BigInt(0);
  private outputController?: ReadableStreamDefaultController<Uint8Array>;
  private aborted = false;
  private controllerClosed = false;
  private abortCallbacks: Array<() => void> = [];
  /** Producers waiting in enqueue() for the consumer to drain the output queue */
  private drainWaiters: Array<() => void> = [];

  outputStream: ReadableStream<Uint8Array>;

  constructor(zip64 = false) {
    this.zip64 = zip64;

    this.outputStream = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          this.outputController = controller;
        },
        // The runtime calls pull whenever the queue drops below the high water mark, which is the
        // signal that a producer paused in enqueue() may continue
        pull: () => {
          this.releaseDrainWaiters();
        },
        cancel: () => {
          // Client disconnected or download was canceled
          this.abort();
        },
      },
      new ByteLengthQueuingStrategy({ highWaterMark: ZIP_OUTPUT_HIGH_WATER_MARK_BYTES }),
    );
  }

  /**
   * Register a callback to be called when the stream is aborted
   * Used to cancel upstream fetch operations
   */
  onAbort(callback: () => void): void {
    this.abortCallbacks.push(callback);
  }

  /**
   * Abort the zip stream and trigger all abort callbacks
   */
  abort(): void {
    if (this.aborted) {
      return;
    }
    this.aborted = true;
    // When stream is cancelled, the controller is automatically closed by the runtime
    this.controllerClosed = true;
    this.abortCallbacks.forEach((callback) => callback());
    this.abortCallbacks = [];
    // A producer paused waiting for the consumer must not hang once there is no consumer
    this.releaseDrainWaiters();
  }

  private releaseDrainWaiters(): void {
    const waiters = this.drainWaiters;
    this.drainWaiters = [];
    waiters.forEach((resolve) => resolve());
  }

  /**
   * True while the output queue is at or above its high water mark on a live stream. desiredSize is
   * null once the stream has errored, and the closed/aborted flags cover the other terminal states.
   */
  private isOutputQueueFull(): boolean {
    if (!this.outputController || this.aborted || this.controllerClosed) {
      return false;
    }
    const { desiredSize } = this.outputController;
    return desiredSize !== null && desiredSize <= 0;
  }

  /**
   * Fail the zip stream so the consumer sees an error instead of waiting forever for more data,
   * then trigger all abort callbacks to stop any remaining downloads
   */
  error(error: unknown): void {
    if (this.aborted) {
      return;
    }
    if (this.outputController && !this.controllerClosed) {
      try {
        this.outputController.error(error);
      } catch {
        // the stream was already closed or cancelled
      }
    }
    this.abort();
  }

  /**
   * Check if the stream has been aborted
   */
  isAborted(): boolean {
    return this.aborted;
  }

  /**
   * Enqueue a chunk and, if that filled the output queue, wait until the consumer has drained it
   * (signalled by the stream's pull callback) before returning. This is what pauses the upstream
   * Salesforce reads while the client is slow, so the zip never buffers more than the high water mark.
   */
  private async enqueue(data: Uint8Array): Promise<void> {
    if (!this.outputController) {
      return;
    }
    this.outputController.enqueue(data);
    while (this.isOutputQueueFull()) {
      await new Promise<void>((resolve) => this.drainWaiters.push(resolve));
    }
  }

  private close(): void {
    if (this.outputController && !this.controllerClosed) {
      try {
        this.outputController.close();
        this.controllerClosed = true;
      } catch (error) {
        // Ignore errors if controller is already closed
        // This can happen in race conditions between client disconnect and finish()
        if (error instanceof TypeError) {
          this.controllerClosed = true;
        } else {
          throw error;
        }
      }
    }
  }

  private getZip64ExtraField(fileSizeBig: bigint, localFileHeaderOffsetBig: bigint): Uint8Array {
    return ZipUtils.createByteArray([
      { data: 0x0001, size: 2 },
      { data: 28, size: 2 },
      { data: fileSizeBig, size: 8 },
      { data: fileSizeBig, size: 8 },
      { data: localFileHeaderOffsetBig, size: 8 },
      { data: 0, size: 4 },
    ]);
  }

  private isWritingFile(): boolean {
    return this.fileRecord.length > 0 && this.fileRecord[this.fileRecord.length - 1].done === false;
  }

  async startFile(fileName: string): Promise<void> {
    if (this.isWritingFile() || this.finished) {
      throw new Error('Cannot start a new file while another file is being written or zip is finished');
    }

    const date = new Date();

    this.fileRecord.push({
      name: fileName,
      sizeBig: BigInt(0),
      crc: new Crc32(),
      done: false,
      date,
      headerOffsetBig: this.byteCounterBig,
    });

    const nameBuffer = new TextEncoder().encode(fileName);
    const header = ZipUtils.createByteArray([
      { data: 0x04034b50, size: 4 },
      { data: 0x002d, size: 2 },
      { data: 0x0808, size: 2 },
      { data: 0x0000, size: 2 },
      { data: ZipUtils.getTimeStruct(date), size: 2 },
      { data: ZipUtils.getDateStruct(date), size: 2 },
      { data: 0x00000000, size: 4 },
      { data: this.zip64 ? 0xffffffff : 0x00000000, size: 4 },
      { data: this.zip64 ? 0xffffffff : 0x00000000, size: 4 },
      { data: nameBuffer.length, size: 2 },
      { data: this.zip64 ? 32 : 0, size: 2 },
      { data: nameBuffer },
      { data: this.zip64 ? this.getZip64ExtraField(BigInt(0), this.byteCounterBig) : new Uint8Array(0) },
    ]);

    await this.enqueue(header);
    this.byteCounterBig += BigInt(header.length);
  }

  async appendData(data: Uint8Array): Promise<void> {
    if (!this.isWritingFile() || this.finished) {
      throw new Error('No file is currently being written');
    }

    await this.enqueue(data);
    this.byteCounterBig += BigInt(data.length);
    const currentFile = this.fileRecord[this.fileRecord.length - 1];
    currentFile.crc.append(data);
    currentFile.sizeBig += BigInt(data.length);
  }

  async endFile(): Promise<void> {
    if (!this.isWritingFile() || this.finished) {
      throw new Error('No file is currently being written');
    }

    const file = this.fileRecord[this.fileRecord.length - 1];
    const dataDescriptor = ZipUtils.createByteArray([
      { data: file.crc.get(), size: 4 },
      { data: file.sizeBig, size: this.zip64 ? 8 : 4 },
      { data: file.sizeBig, size: this.zip64 ? 8 : 4 },
    ]);
    await this.enqueue(dataDescriptor);
    this.byteCounterBig += BigInt(dataDescriptor.length);
    this.fileRecord[this.fileRecord.length - 1].done = true;
  }

  async finish(): Promise<void> {
    if (this.isWritingFile() || this.finished) {
      throw new Error('Cannot finish zip while a file is being written or zip is already finished');
    }

    let centralDirectorySizeBig = BigInt(0);
    const centralDirectoryStartBig = this.byteCounterBig;

    for (const file of this.fileRecord) {
      const { date, crc, sizeBig, name, headerOffsetBig } = file;
      const nameBuffer = new TextEncoder().encode(name);
      const header = ZipUtils.createByteArray([
        { data: 0x02014b50, size: 4 },
        { data: 0x002d, size: 2 },
        { data: 0x002d, size: 2 },
        { data: 0x0808, size: 2 },
        { data: 0x0000, size: 2 },
        { data: ZipUtils.getTimeStruct(date), size: 2 },
        { data: ZipUtils.getDateStruct(date), size: 2 },
        { data: crc.get(), size: 4 },
        { data: this.zip64 ? 0xffffffff : Number(sizeBig), size: 4 },
        { data: this.zip64 ? 0xffffffff : Number(sizeBig), size: 4 },
        { data: nameBuffer.length, size: 2 },
        { data: this.zip64 ? 32 : 0, size: 2 },
        { data: 0x0000, size: 2 },
        { data: 0x0000, size: 2 },
        { data: 0x0000, size: 2 },
        { data: 0x00000000, size: 4 },
        { data: this.zip64 ? 0xffffffff : Number(headerOffsetBig), size: 4 },
        { data: nameBuffer },
        { data: this.zip64 ? this.getZip64ExtraField(sizeBig, headerOffsetBig) : new Uint8Array(0) },
      ]);
      await this.enqueue(header);
      this.byteCounterBig += BigInt(header.length);
      centralDirectorySizeBig += BigInt(header.length);
    }

    if (this.zip64) {
      const zip64EndOfCentralDirectoryRecordStartBig = this.byteCounterBig;
      const zip64EndOfCentralDirectoryRecord = ZipUtils.createByteArray([
        { data: 0x06064b50, size: 4 },
        { data: 44, size: 8 },
        { data: 0x002d, size: 2 },
        { data: 0x002d, size: 2 },
        { data: 0, size: 4 },
        { data: 0, size: 4 },
        { data: this.fileRecord.length, size: 8 },
        { data: this.fileRecord.length, size: 8 },
        { data: centralDirectorySizeBig, size: 8 },
        { data: centralDirectoryStartBig, size: 8 },
      ]);
      await this.enqueue(zip64EndOfCentralDirectoryRecord);
      this.byteCounterBig += BigInt(zip64EndOfCentralDirectoryRecord.length);

      const zip64EndOfCentralDirectoryLocator = ZipUtils.createByteArray([
        { data: 0x07064b50, size: 4 },
        { data: 0, size: 4 },
        { data: zip64EndOfCentralDirectoryRecordStartBig, size: 8 },
        { data: 1, size: 4 },
      ]);
      await this.enqueue(zip64EndOfCentralDirectoryLocator);
      this.byteCounterBig += BigInt(zip64EndOfCentralDirectoryLocator.length);
    }

    const endOfCentralDirectoryRecord = ZipUtils.createByteArray([
      { data: 0x06054b50, size: 4 },
      { data: 0, size: 2 },
      { data: 0, size: 2 },
      { data: this.zip64 ? 0xffff : this.fileRecord.length, size: 2 },
      { data: this.zip64 ? 0xffff : this.fileRecord.length, size: 2 },
      { data: this.zip64 ? 0xffffffff : Number(centralDirectorySizeBig), size: 4 },
      { data: this.zip64 ? 0xffffffff : Number(centralDirectoryStartBig), size: 4 },
      { data: 0, size: 2 },
    ]);
    await this.enqueue(endOfCentralDirectoryRecord);
    this.byteCounterBig += BigInt(endOfCentralDirectoryRecord.length);

    this.close();
    this.finished = true;
  }
}

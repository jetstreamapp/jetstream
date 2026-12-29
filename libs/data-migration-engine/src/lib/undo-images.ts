import { getImageFields } from './batches';
import type { EngineContext } from './context';
import { to15 } from './soql';
import type { LedgerRecord, SfRecord } from './types';

export interface RowImages {
  /** The values from before the run */
  before: SfRecord;
  /** What the run left in those fields */
  after: SfRecord;
  /** The oldest image, with who saved the record last by then */
  first?: SfRecord;
}

/** What the updates of the run changed in these records, by source Id */
export async function readImages(
  { staging }: Pick<EngineContext, 'staging'>,
  sobject: string,
  rows: LedgerRecord[],
): Promise<Map<string, RowImages>> {
  const chunks = new Map<string, SfRecord[]>();
  const readImage = async (area: 'before' | 'intended' | 'after', image: string): Promise<SfRecord | undefined> => {
    const [chunk, index] = image.split(':').map(Number);
    const key = `${area}:${chunk}`;
    if (!chunks.has(key)) {
      // Only the before image is always there: the others are missing in older runs, or when the read failed
      chunks.set(
        key,
        area === 'before' ? await staging.readChunk(area, sobject, chunk) : await staging.readChunk(area, sobject, chunk).catch(() => []),
      );
    }
    return chunks.get(key)?.[index];
  };
  const images = new Map<string, RowImages>();
  for (const row of rows) {
    const before: SfRecord = {};
    const after: SfRecord = {};
    let first: SfRecord | undefined;
    for (const image of row.beforeImages ?? []) {
      const values = await readImage('before', image);
      // In older runs a retry could match a record to another target, whose values must not end up in this one
      if (values?.Id && to15(values.Id) !== to15(row.targetId ?? '')) {
        continue;
      }
      first ??= values;
      // The oldest image of a field holds its value from before the run, the newest what the run left in it
      getImageFields(values)
        .filter((fieldName) => !(fieldName in before))
        .forEach((fieldName) => (before[fieldName] = values?.[fieldName]));
      Object.assign(after, await readImage('intended', image), await readImage('after', image));
    }
    images.set(row.sourceId, { before, after, first });
  }
  return images;
}

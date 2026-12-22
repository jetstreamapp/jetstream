import { DATE_FORMATS } from '@jetstream/shared/constants';
import { transformRecordForDataLoad } from '../utils';

const DATE_ERROR = /error reading one or more date fields/;

describe('transformRecordForDataLoad', () => {
  // Winter in a timezone with DST, so that the current offset (-07:00) differs from the offset of summer records (-06:00)
  beforeEach(() => {
    vi.stubEnv('TZ', 'America/Denver');
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2024-12-15T18:00:00Z') });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  describe('date', () => {
    it.each([
      ['07/01/2024', DATE_FORMATS.MM_DD_YYYY, '2024-07-01'],
      ['7/1/24', DATE_FORMATS.MM_DD_YYYY, '2024-07-01'],
      ['07.01.2024', DATE_FORMATS.DD_MM_YYYY, '2024-01-07'],
      ['2024-07-01', DATE_FORMATS.MM_DD_YYYY, '2024-07-01'],
      ['2024/07/01', DATE_FORMATS.MM_DD_YYYY, '2024-07-01'],
      [' 07/01/2024 ', DATE_FORMATS.MM_DD_YYYY, '2024-07-01'],
      ['7/1/2024 10:00', DATE_FORMATS.MM_DD_YYYY, '2024-07-01'],
    ])('should convert "%s" using %s', (value, dateFormat, expected) => {
      expect(transformRecordForDataLoad(value, 'date', dateFormat)).toBe(expected);
    });

    it.each(['05-Jan-2024', 'Jan 5, 2024', '20240105', '2024-7', '13/45/2024', 20240105])(
      'should throw instead of returning a blank for "%s"',
      (value) => {
        expect(() => transformRecordForDataLoad(value, 'date', DATE_FORMATS.MM_DD_YYYY)).toThrow(DATE_ERROR);
      },
    );

    it.each(['', ' ', '-', 'N/A', '#N/A', '0', null])('should treat the placeholder "%s" as blank', (value) => {
      expect(transformRecordForDataLoad(value, 'date', DATE_FORMATS.MM_DD_YYYY)).toBeNull();
    });
  });

  describe('datetime', () => {
    it.each([
      // offset is based on the date of the record
      ['07/01/2024 3:00 PM', '2024-07-01T15:00:00-06:00'],
      ['01/02/2024 3:00 PM', '2024-01-02T15:00:00-07:00'],
      ['07/01/2024 3:00:05PM', '2024-07-01T15:00:05-06:00'],
      ['07/01/2024 15:00', '2024-07-01T15:00:00-06:00'],
      ['07/01/2024T15:00:00', '2024-07-01T15:00:00-06:00'],
      ['2024-07-01 3:00 PM', '2024-07-01T15:00:00-06:00'],
      ['07/01/2024 12:00 AM', '2024-07-01T00:00:00-06:00'],
      ['07/01/2024  3:00\u202fPM', '2024-07-01T15:00:00-06:00'],
      ['07/01/2024 15:30:00.123', '2024-07-01T15:30:00-06:00'],
      // explicit zone is honored
      ['01/02/2024 10:00:00Z', '2024-01-02T03:00:00-07:00'],
      ['01/02/2024 10:00:00.000Z', '2024-01-02T03:00:00-07:00'],
      ['01/02/2024 10:00 UTC', '2024-01-02T03:00:00-07:00'],
      ['01/02/2024 10:00:00+05:00', '2024-01-01T22:00:00-07:00'],
      ['01/02/2024 10:00:00 -0500', '2024-01-02T08:00:00-07:00'],
      // no time portion
      ['07/01/2024', '2024-07-01T00:00:00Z'],
      // ISO8601
      ['2024-07-01T15:00:00.000Z', '2024-07-01T09:00:00-06:00'],
      ['2024-07-01', '2024-07-01T00:00:00-06:00'],
    ])('should convert "%s"', (value, expected) => {
      expect(transformRecordForDataLoad(value, 'datetime', DATE_FORMATS.MM_DD_YYYY)).toBe(expected);
    });

    it('should always use the selected date format for locale formatted values', () => {
      expect(transformRecordForDataLoad('05/06/2024, 3:00 PM', 'datetime', DATE_FORMATS.DD_MM_YYYY)).toBe('2024-06-05T15:00:00-06:00');
    });

    it.each(['07/01/2024 25:00', '07/01/2024 3:00 PM EST', '05-Jan-2024 3:00 PM', '13/45/2024 3:00 PM', 45000.5])(
      'should throw for "%s"',
      (value) => {
        expect(() => transformRecordForDataLoad(value, 'datetime', DATE_FORMATS.MM_DD_YYYY)).toThrow(DATE_ERROR);
      },
    );

    it.each(['', ' ', '-', '#N/A', null])('should treat the placeholder "%s" as blank', (value) => {
      expect(transformRecordForDataLoad(value, 'datetime', DATE_FORMATS.MM_DD_YYYY)).toBeNull();
    });
  });
});

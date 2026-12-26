import { beforeEach, describe, expect, it, vi } from 'vitest';
import { emitSocketEvent } from '../../controllers/socket.controller';
import * as userSyncDbService from '../../db/data-sync.db';
import { emitRecordSyncEventsToOtherClients } from '../data-sync-broadcast.service';

vi.mock('@jetstream/api-config', () => ({ logger: { error: vi.fn() } }));
vi.mock('../../controllers/socket.controller', () => ({
  emitSocketEvent: vi.fn(),
  socketRoomForDevice: (userId: string, deviceId: string) => `device:${userId}:${deviceId}`,
  socketRoomForSession: (sessionId: string) => `session:${sessionId}`,
}));
vi.mock('../../db/data-sync.db', () => ({
  SYNC_CURSOR_START: new Date(0),
  findByKeys: vi.fn(),
  getUserRevision: vi.fn(async () => 7),
}));

describe('emitRecordSyncEventsToOtherClients', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends the changed records without moving the receiving v1 client past records it has not fetched', async () => {
    const records = [{ key: 'qh_1', hashedKey: 'hash-1' }] as never;
    vi.mocked(userSyncDbService.findByKeys).mockResolvedValue({ records, hasMore: false, updatedAt: new Date(), lastKey: 'qh_1' });

    await emitRecordSyncEventsToOtherClients(
      { deviceId: 'device-1' },
      { userId: 'user-1', clientId: 'client-1', data: { hashedKeys: ['hash-1'] } },
    );

    expect(userSyncDbService.findByKeys).toHaveBeenCalledWith({ userId: 'user-1', hashedKeys: ['hash-1'] });
    expect(emitSocketEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'RECORD_SYNC',
        exceptRooms: ['device:user-1:device-1'],
        payload: expect.objectContaining({ records, updatedAt: new Date(0) }),
      }),
    );
    expect(emitSocketEvent).toHaveBeenCalledWith(expect.objectContaining({ event: 'DATA_SYNC_POKE', payload: { revision: 7 } }));
  });
});

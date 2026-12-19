import { describe, it, before, mock } from 'node:test';
import assert from 'node:assert/strict';
// Load the core entry point first; the debrid services import each other.
import '../index.js';
import { settingsStore } from '../config/index.js';
import { SettingsRepository } from '../db/repositories/settings.js';
import { StremThruService } from './stremthru.js';

before(async () => {
  mock.method(SettingsRepository, 'getAll', async () => []);
  mock.method(SettingsRepository, 'getVersion', async () => 0);
  await settingsStore.initialise();
});

function service(treatUnknownAsCached = false) {
  const s = new StremThruService({
    serviceName: 'torbox',
    stremthru: {
      baseUrl: 'https://stremthru.test',
      store: 'torbox',
      token: 'test',
    },
    capabilities: { torrents: true, usenet: true },
    usenetOptions: { treatUnknownAsCached },
  });
  (s as any).checkCacheGetMany = async (hashes: string[]) =>
    hashes.map((hash) => ({ id: -1, hash, status: 'cached' }));
  return s;
}

describe('StremThruService', () => {
  it('keeps a cached magnet available over a failed library item', async () => {
    const s = service();
    s.listMagnets = async () => [{ id: 1, hash: 'ABC', status: 'failed' }];
    const [result] = await s.checkMagnets(['abc']);
    assert.equal(result.status, 'cached');
  });

  it('keeps a cached NZB available over a failed library item', async () => {
    const s = service();
    s.listNzbs = async () => [{ id: 1, hash: 'ABC', status: 'failed' }];
    const [result] = await s.checkNzbs([{ hash: 'abc' }]);
    assert.equal(result.status, 'cached');
  });

  it('marks an NZB failed when unknown is treated as cached', async () => {
    const s = service(true);
    s.listNzbs = async () => [{ id: 1, hash: 'ABC', status: 'failed' }];
    const [result] = await s.checkNzbs([{ hash: 'abc' }]);
    assert.equal(result.status, 'failed');
  });

  it('marks an uncached magnet with a failed library item as failed', async () => {
    const s = service();
    (s as any).checkCacheGetMany = async (hashes: string[]) =>
      hashes.map((hash) => ({ id: -1, hash, status: 'queued' }));
    s.listMagnets = async () => [{ id: 1, hash: 'ABC', status: 'failed' }];
    const [result] = await s.checkMagnets(['abc']);
    assert.equal(result.status, 'failed');
  });
});

import { describe, it, before, mock } from 'node:test';
import assert from 'node:assert/strict';
// Load the core entry point first; the debrid services import each other.
import '../index.js';
import { settingsStore } from '../config/index.js';
import { SettingsRepository } from '../db/repositories/settings.js';
import { Cache, DistributedLock } from '../utils/index.js';
import { DebridFailureCache } from './base.js';
import { TorboxDebridService } from './torbox.js';
import { runPlayChain, type FailoverAttempt } from '../main/failover.js';
import {
  FAILOVER_LOST,
  getNoLinkState,
  markNoLinkFailed,
  removeDownloadOnAbort,
  setNoLink,
} from './utils.js';

before(async () => {
  mock.method(SettingsRepository, 'getAll', async () => []);
  mock.method(SettingsRepository, 'getVersion', async () => 0);
  await settingsStore.initialise();
  mock.method(DebridFailureCache, 'check', async () => {});
  mock.method(DebridFailureCache, 'mark', async () => {});
  (TorboxDebridService as any).playbackLinkCache = Cache.getInstance(
    'tb:link:test',
    undefined,
    'memory'
  );
  mock.method(
    DistributedLock.getInstance(),
    'withLock',
    async (_key: string, fn: () => Promise<unknown>) => ({
      result: await fn(),
      cached: false,
    })
  );
});

const playback = {
  type: 'usenet' as const,
  hash: 'abc',
  nzb: 'https://indexer.test/getnzb?id=1',
};

describe('TorboxDebridService', () => {
  it('fails an NZB that is already failed when added', async () => {
    const s = new TorboxDebridService({ token: 'test' });
    s.addNzb = async () => ({ id: 7, status: 'failed' });
    const removed: string[] = [];
    s.removeNzb = async (id) => {
      removed.push(id);
    };
    const controller = new AbortController();
    await assert.rejects(
      s.resolve(playback, 'Film.mkv', false, undefined, controller.signal),
      { code: 'DOWNLOAD_FAILED', body: { id: 7 } }
    );
    controller.abort(FAILOVER_LOST);
    assert.deepEqual(removed, ['7']);

    await assert.rejects(s.resolve(playback, 'Film.mkv', false), {
      code: 'DOWNLOAD_FAILED',
    });
  });

  it('resolves again after a lost race removed the download', async () => {
    const s = new TorboxDebridService({ token: 'test' });
    let adds = 0;
    s.addNzb = async () => ({ id: 8 + adds++, status: 'downloading' });
    s.removeNzb = async () => {};
    const lost = { ...playback, nzb: 'https://indexer.test/getnzb?id=2' };
    const controller = new AbortController();
    assert.equal(
      await s.resolve(lost, 'Film.mkv', false, undefined, controller.signal),
      undefined
    );
    controller.abort(FAILOVER_LOST);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(await s.resolve(lost, 'Film.mkv', false), undefined);
    assert.equal(adds, 2);
  });

  it("skips another account's cached failure after its own download was removed", async () => {
    const s = new TorboxDebridService({ token: 'test' });
    s.addNzb = async () => ({ id: 20, status: 'downloading' });
    s.removeNzb = async () => {};
    const shared = { ...playback, nzb: 'https://indexer.test/getnzb?id=3' };
    const controller = new AbortController();
    await s.resolve(shared, 'Film.mkv', false, undefined, controller.signal);
    controller.abort(FAILOVER_LOST);
    await new Promise((resolve) => setImmediate(resolve));
    const check = mock.method(DebridFailureCache, 'check', async () => {
      throw new Error('another account failed');
    });
    try {
      assert.equal(await s.resolve(shared, 'Film.mkv', false), undefined);
    } finally {
      check.mock.restore();
    }
  });

  it('skips it with Cache and Play on too', async () => {
    const s = new TorboxDebridService(
      { token: 'test' },
      { pollInterval: 1, maxWaitTime: 5 }
    );
    s.addNzb = async () => ({ id: 21, status: 'downloading' });
    s.removeNzb = async () => {};
    (s as any)._fetchNzbList = async () => [{ id: 21, status: 'downloading' }];
    const shared = { ...playback, nzb: 'https://indexer.test/getnzb?id=4' };
    const controller = new AbortController();
    await s.resolve(shared, 'Film.mkv', false, undefined, controller.signal);
    controller.abort(FAILOVER_LOST);
    await new Promise((resolve) => setImmediate(resolve));
    const check = mock.method(DebridFailureCache, 'check', async () => {
      throw new Error('another account failed');
    });
    try {
      await assert.rejects(s.resolve(shared, 'Film.mkv', true), {
        code: 'TIMEOUT',
      });
    } finally {
      check.mock.restore();
    }
  });

  it('reports a library item that fails while polling as failed on retry', async () => {
    const s = new TorboxDebridService(
      { token: 'test' },
      { pollInterval: 1, maxWaitTime: 50 }
    );
    let polls = 0;
    (s as any)._fetchNzbList = async () => [
      { id: 9, hash: 'lib', status: polls++ === 0 ? 'downloading' : 'failed' },
    ];
    const library = {
      type: 'usenet' as const,
      hash: 'lib',
      serviceItemId: '9',
    };
    await assert.rejects(s.resolve(library, 'Show.mkv', true), {
      code: 'DOWNLOAD_FAILED',
    });
    await assert.rejects(s.resolve(library, 'Show.mkv', false), {
      code: 'DOWNLOAD_FAILED',
    });
  });

  it("keeps another download's pending entry when a poll fails", async () => {
    const s = new TorboxDebridService(
      { token: 'test' },
      { pollInterval: 20, maxWaitTime: 100 }
    );
    let polls = 0;
    (s as any)._fetchNzbList = async (id: string) => [
      id === '9'
        ? {
            id: 9,
            hash: 'two',
            status: polls++ === 0 ? 'downloading' : 'failed',
          }
        : { id: 10, hash: 'two', status: 'downloading' },
    ];
    const item = (serviceItemId: string) => ({
      type: 'usenet' as const,
      hash: 'two',
      serviceItemId,
    });
    const failing = s.resolve(item('9'), 'Show.mkv', true);
    assert.equal(await s.resolve(item('10'), 'Show.mkv', false), undefined);
    await assert.rejects(failing, { code: 'DOWNLOAD_FAILED' });
    (s as any)._fetchNzbList = async () => {
      throw new Error('pending entry was not reused');
    };
    assert.equal(await s.resolve(item('10'), 'Show.mkv', false), undefined);
  });
});

const cache = Cache.getInstance<string, string | null>(
  'no-link:test',
  undefined,
  'memory'
);

describe('setNoLink', () => {
  it('never replaces a stored link', async () => {
    await cache.set('linked', 'https://cdn.test/a', 60, true);
    await setNoLink(cache, 'linked', 1, 0);
    assert.equal(await cache.get('linked'), 'https://cdn.test/a');
  });

  it('waits on the download it was last written for', async () => {
    await setNoLink(cache, 'shared', 1, 0);
    await setNoLink(cache, 'shared', 2, 0);
    await markNoLinkFailed('shared', 1);
    assert.equal(await getNoLinkState('shared'), 'pending');
    await markNoLinkFailed('shared', 2);
    assert.equal(await getNoLinkState('shared'), 'failed');
  });

  it('writes no pending record when the hold cannot be recorded', async () => {
    await setNoLink(cache, 'unheld', 1, 0);
    await markNoLinkFailed('unheld', 1);
    const cas = mock.method(
      Cache.prototype,
      'compareAndSet',
      async () => false
    );
    try {
      await setNoLink(cache, 'unheld', 2, 0);
    } finally {
      cas.mock.restore();
    }
    assert.equal(await getNoLinkState('unheld'), 'failed');
  });
});

describe('getNoLinkState', () => {
  it('counts an entry with no pending record as pending', async () => {
    await cache.set('old', null, 60, true);
    assert.equal(await getNoLinkState('old'), 'pending');
  });

  it('never lets a removal hide a failure', async () => {
    await setNoLink(cache, 'gone', 3, 0);
    await markNoLinkFailed('gone', 3, 'removed');
    assert.equal(await getNoLinkState('gone'), 'removed');
    await setNoLink(cache, 'bad', 4, 0);
    await markNoLinkFailed('bad', 4);
    await markNoLinkFailed('bad', 4, 'removed');
    assert.equal(await getNoLinkState('bad'), 'failed');
  });
});

describe('runPlayChain', () => {
  function attempt(
    key: string,
    id: number,
    removed: string[],
    error: { code: string; body?: { id: number } }
  ): FailoverAttempt {
    return {
      label: key,
      resolve: (signal) => {
        removeDownloadOnAbort(signal, { id, key }, async (removedId) => {
          removed.push(removedId);
        });
        const fail = () =>
          Object.assign(new Error(error.code), { code: error.code, ...error });
        if (error.code === 'fail') return Promise.reject(fail());
        return new Promise((_, reject) =>
          signal?.addEventListener('abort', () => reject(fail()))
        );
      },
    };
  }
  const cfg = { parallel: 2, staggerMs: 0, preferredGraceMs: 0, maxWaitMs: 20 };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  it('removes a download with no matching file after the deadline', async () => {
    await setNoLink(cache, 'episode-2', 11, 0);
    const removed: string[] = [];
    const result = await runPlayChain(
      [
        attempt('episode-2', 11, removed, {
          code: 'NO_MATCHING_FILE',
          body: { id: 11 },
        }),
      ],
      cfg
    );
    assert.equal(result.url, undefined);
    await settle();
    assert.deepEqual(removed, ['11']);
  });

  it('keeps it while a play of another key waits on it', async () => {
    await setNoLink(cache, 'episode-1', 12, 0);
    await setNoLink(cache, 'episode-3', 12, 0);
    const removed: string[] = [];
    await runPlayChain(
      [
        attempt('episode-3', 12, removed, {
          code: 'NO_MATCHING_FILE',
          body: { id: 12 },
        }),
      ],
      cfg
    );
    await settle();
    assert.deepEqual(removed, []);
  });

  it('keeps it when the late error is about another item', async () => {
    await setNoLink(cache, 'episode-4', 13, 0);
    const removed: string[] = [];
    await runPlayChain(
      [
        attempt('episode-4', 13, removed, {
          code: 'NO_MATCHING_FILE',
          body: { id: 99 },
        }),
      ],
      cfg
    );
    await settle();
    assert.deepEqual(removed, []);
  });

  it('tells a play that started waiting during the removal', async () => {
    await setNoLink(cache, 'episode-5', 14, 0);
    await runPlayChain(
      [
        {
          label: 'episode-5',
          resolve: (signal) => {
            removeDownloadOnAbort(signal, { id: 14, key: 'episode-5' }, () =>
              setNoLink(cache, 'episode-6', 14, 0)
            );
            return new Promise((_, reject) =>
              signal?.addEventListener('abort', () =>
                reject(
                  Object.assign(new Error('No matching file found'), {
                    code: 'NO_MATCHING_FILE',
                    body: { id: 14 },
                  })
                )
              )
            );
          },
        },
      ],
      cfg
    );
    await settle();
    assert.equal(await getNoLinkState('episode-6'), 'removed');
  });

  it("keeps a failed attempt's download while another play waits on it", async () => {
    await setNoLink(cache, 'episode-7', 15, 0);
    await setNoLink(cache, 'episode-8', 15, 0);
    const removed: string[] = [];
    await runPlayChain(
      [attempt('episode-8', 15, removed, { code: 'fail' })],
      cfg
    );
    await settle();
    assert.deepEqual(removed, []);
  });
});

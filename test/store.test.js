// -----------------------------------------------------------------------------
// FileStore on a real temporary directory: the state reaches the disk through
// a temporary file synced, a rename, and a sync of the directory (without it
// the rename may be lost on a power cut).
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStore, StoreUnreadable } from '../src/store.js';

test('save: temporary file synced, renamed, then the directory synced; mode 0600', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'solar-manager-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const events = [];
  const fs = {
    readFile,
    rename: async (from, to) => {
      events.push([
        'rename',
        from === join(dir, 'solar-manager.json.tmp') && to === join(dir, 'solar-manager.json'),
      ]);
      return rename(from, to);
    },
    open: async (path, ...args) => {
      const handle = await open(path, ...args);
      const kind = path === dir ? 'dir' : 'file';
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        events.push(['sync', kind]);
        return sync();
      };
      return handle;
    },
  };
  const store = new FileStore({ dir, fs });
  await store.save({ usage: { day: '2026-11-11', used: 42 } });
  assert.deepEqual(events, [
    ['sync', 'file'],
    ['rename', true],
    ['sync', 'dir'],
  ]);
  assert.deepEqual(await store.load(), { usage: { day: '2026-11-11', used: 42 } });
  assert.deepEqual(await readdir(dir), ['solar-manager.json']);
  assert.equal((await stat(join(dir, 'solar-manager.json'))).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await readFile(join(dir, 'solar-manager.json'), 'utf8')).usage.used, 42);
});

// load(): no chmod (skipped as root, in Docker): the failures come from an
// injected `fs` or from what the file holds, so every case runs as root too.

/** An `fs` whose readFile fails with `code`; renames recorded. */
function failingRead(code) {
  const renames = [];
  return {
    renames,
    fs: {
      open,
      readFile: async () => {
        throw Object.assign(new Error(code), { code });
      },
      rename: async (from, to) => {
        renames.push([from, to]);
      },
    },
  };
}

async function tempStore(t, fs) {
  const dir = await mkdtemp(join(tmpdir(), 'solar-manager-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, store: new FileStore({ dir, ...(fs ? { fs } : {}) }) };
}

test('load: EACCES or EIO is unreadable (never empty), nothing moved; ENOENT is empty', async () => {
  for (const code of ['EACCES', 'EIO']) {
    const { fs, renames } = failingRead(code);
    const store = new FileStore({ dir: '/nowhere', fs });
    await assert.rejects(store.load(), (err) => {
      assert.ok(err instanceof StoreUnreadable, code);
      assert.match(err.message, new RegExp(code));
      return true;
    });
    assert.deepEqual(renames, [], code);
  }
  const { fs } = failingRead('ENOENT');
  assert.deepEqual(await new FileStore({ dir: '/nowhere', fs }).load(), {});
});

test('load: a directory in place of the file (EISDIR) is unreadable', async (t) => {
  const { dir, store } = await tempStore(t);
  await mkdir(join(dir, 'solar-manager.json'));
  await assert.rejects(store.load(), StoreUnreadable);
  assert.deepEqual(await readdir(dir), ['solar-manager.json']);
});

test('load: a file over 1 MB is unreadable, even valid JSON, and left in place', async (t) => {
  const { dir, store } = await tempStore(t);
  const big = JSON.stringify({ usage: [], pad: 'x'.repeat(1024 * 1024) });
  await writeFile(join(dir, 'solar-manager.json'), big);
  await assert.rejects(store.load(), /too large/);
  assert.deepEqual(await readdir(dir), ['solar-manager.json']);
});

test('load: torn JSON, an array or a number is moved to .bad and read as empty', async (t) => {
  for (const text of ['{"usage":[[1,2]', '[[1,2]]', '42']) {
    const { dir, store } = await tempStore(t);
    await writeFile(join(dir, 'solar-manager.json'), text);
    assert.deepEqual(await store.load(), {}, text);
    assert.deepEqual(await readdir(dir), ['solar-manager.json.bad'], text);
    assert.equal(await readFile(join(dir, 'solar-manager.json.bad'), 'utf8'), text);
  }
});

test('load: a torn file that cannot be moved to .bad is unreadable (never overwritten)', async (t) => {
  const { dir } = await tempStore(t);
  await writeFile(join(dir, 'solar-manager.json'), '{"torn');
  const fs = {
    open,
    readFile,
    rename: async () => {
      throw Object.assign(new Error('EROFS'), { code: 'EROFS' });
    },
  };
  const store = new FileStore({ dir, fs });
  await assert.rejects(
    store.load(),
    (err) => err instanceof StoreUnreadable && /EROFS/.test(err.message),
  );
  assert.equal(await readFile(join(dir, 'solar-manager.json'), 'utf8'), '{"torn');
});

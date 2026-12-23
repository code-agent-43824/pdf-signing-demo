const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { afterEach, test } = require('node:test');
const {
  StorageLimitError,
  createResultStore,
  createSessionStore,
} = require('../src/storage/lifecycle');

const tempDirs = [];

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-signing-storage-'));
  tempDirs.push(dir);
  return dir;
}

test('session state machine releases buffers on completed, failed and expired states', () => {
  let timestamp = 1000;
  const store = createSessionStore({
    ttlMs: 100,
    tombstoneTtlMs: 200,
    maxSessions: 3,
    maxSessionsPerOwner: 2,
    maxMemoryBytes: 12,
    now: () => timestamp,
  });

  const completed = store.create({ preparedPdf: Buffer.alloc(4) }, 'owner-a');
  const failed = store.create({ preparedPdf: Buffer.alloc(4) }, 'owner-a');
  assert.equal(store.stats().memoryBytes, 8);
  assert.throws(
    () => store.create({ preparedPdf: Buffer.alloc(1) }, 'owner-a'),
    (error) => error instanceof StorageLimitError && error.code === 'SESSION_OWNER_LIMIT',
  );

  assert.equal(store.complete(completed), true);
  assert.equal(store.fail(failed), true);
  assert.equal(store.getPrepared(completed), null);
  assert.equal(store.stats().memoryBytes, 0);
  assert.deepEqual(
    {
      prepared: store.stats().prepared,
      completed: store.stats().completed,
      failed: store.stats().failed,
    },
    { prepared: 0, completed: 1, failed: 1 },
  );

  const expired = store.create({ preparedPdf: Buffer.alloc(12) }, 'owner-b');
  timestamp += 101;
  assert.equal(store.getPrepared(expired), null);
  assert.equal(store.stats().expired, 1);
  assert.equal(store.stats().memoryBytes, 0);

  timestamp += 200;
  store.cleanup();
  assert.deepEqual(
    {
      prepared: store.stats().prepared,
      completed: store.stats().completed,
      failed: store.stats().failed,
      expired: store.stats().expired,
    },
    { prepared: 0, completed: 0, failed: 0, expired: 0 },
  );
});

test('session store enforces total memory and active-session limits', () => {
  const store = createSessionStore({
    ttlMs: 1000,
    maxSessions: 2,
    maxSessionsPerOwner: 2,
    maxMemoryBytes: 8,
  });
  store.create({ one: Buffer.alloc(5) }, 'owner-a');
  assert.throws(
    () => store.create({ two: Buffer.alloc(4) }, 'owner-b'),
    (error) => error instanceof StorageLimitError && error.code === 'SESSION_MEMORY_LIMIT',
  );
  store.create({ two: Buffer.alloc(3) }, 'owner-b');
  assert.throws(
    () => store.create({}, 'owner-c'),
    (error) => error instanceof StorageLimitError && error.code === 'SESSION_COUNT_LIMIT',
  );
});

test('a document store keeps the newest uploads of an owner', () => {
  let timestamp = 1000;
  const store = createSessionStore({
    ttlMs: 1000,
    maxSessions: 4,
    maxSessionsPerOwner: 2,
    maxMemoryBytes: 64,
    evictOldestPerOwner: true,
    now: () => timestamp,
  });
  const first = store.create({ pdf: Buffer.alloc(4) }, 'owner-a');
  timestamp += 1;
  const second = store.create({ pdf: Buffer.alloc(4) }, 'owner-a');
  const other = store.create({ pdf: Buffer.alloc(4) }, 'owner-b');
  timestamp += 1;
  const third = store.create({ pdf: Buffer.alloc(4) }, 'owner-a');

  assert.equal(store.getPrepared(first), null, 'the oldest upload of the owner is evicted');
  for (const id of [second, third, other]) assert.ok(store.getPrepared(id));
  assert.equal(store.stats().memoryBytes, 12);
  assert.equal(store.stats().expired, 1);
});

test('an owner cannot take the whole session memory', () => {
  let timestamp = 1000;
  const store = createSessionStore({
    ttlMs: 1000,
    maxSessions: 8,
    maxSessionsPerOwner: 3,
    maxMemoryBytes: 16,
    maxMemoryBytesPerOwner: 8,
    evictOldestPerOwner: true,
    now: () => timestamp,
  });
  const ids = [];
  for (let index = 0; index < 3; index += 1) {
    ids.push(store.create({ pdf: Buffer.alloc(4) }, 'owner-a'));
    timestamp += 1;
  }
  assert.equal(store.getPrepared(ids[0]), null);
  assert.ok(store.getPrepared(ids[1]) && store.getPrepared(ids[2]));
  assert.ok(store.create({ pdf: Buffer.alloc(8) }, 'owner-b'));
  assert.throws(
    () => store.create({ pdf: Buffer.alloc(9) }, 'owner-a'),
    (error) => error instanceof StorageLimitError && error.code === 'SESSION_MEMORY_LIMIT',
  );
  assert.ok(store.getPrepared(ids[2]), 'an impossible entry evicts nothing');
});

test('a full document store replaces the least recently used document', () => {
  let timestamp = 1000;
  const store = createSessionStore({
    ttlMs: 1000,
    maxSessions: 2,
    maxSessionsPerOwner: 2,
    maxMemoryBytes: 8,
    evictOldestPerOwner: true,
    evictLeastRecentlyUsed: true,
    now: () => timestamp,
  });
  const first = store.create({ pdf: Buffer.alloc(2) }, 'owner-a');
  timestamp += 1;
  const second = store.create({ pdf: Buffer.alloc(2) }, 'owner-b');
  timestamp += 1;
  assert.ok(store.getPrepared(first));
  timestamp += 1;
  const third = store.create({ pdf: Buffer.alloc(2) }, 'owner-c');
  assert.equal(store.getPrepared(second), null, 'the document nobody used is replaced');
  assert.ok(store.getPrepared(first) && store.getPrepared(third));

  store.create({ pdf: Buffer.alloc(8) }, 'owner-d');
  assert.equal(store.stats().prepared, 1, 'a large document frees as much memory as it needs');
  assert.equal(store.stats().memoryBytes, 8);
});

test('the result limits of an owner are asked before signing and leave room for others', async () => {
  let timestamp = 1000;
  const store = createResultStore({
    resultsDir: makeTempDir(),
    ttlMs: 100,
    maxResults: 4,
    maxResultsPerOwner: 2,
    maxDiskBytes: 32,
    maxDiskBytesPerOwner: 10,
    now: () => timestamp,
  });
  const ownerLimit = (error) =>
    error instanceof StorageLimitError && error.code === 'RESULT_OWNER_LIMIT';
  await store.assertCapacity('owner-a', 10);
  await assert.rejects(store.assertCapacity('owner-a', 11), ownerLimit);
  await store.save(Buffer.alloc(6), 'a.pdf', 'owner-a');
  await assert.rejects(store.assertCapacity('owner-a', 5), ownerLimit);
  await store.save(Buffer.alloc(1), 'a.pdf', 'owner-a');
  await assert.rejects(store.assertCapacity('owner-a', 1), ownerLimit);
  await store.assertCapacity('owner-b', 10);
  // A session opened before the limit was reached can still be completed.
  const signed = await store.save(Buffer.alloc(1), 'a.pdf', 'owner-a');
  assert.ok(store.resolve(signed.downloadToken));

  timestamp += 101;
  await store.assertCapacity('owner-a', 10);
  store.close();
});

test('result capabilities are reusable until expiry and cleanup removes files', async () => {
  let timestamp = 5000;
  const resultsDir = makeTempDir();
  fs.writeFileSync(path.join(resultsDir, 'orphan.pdf'), 'orphan');
  fs.writeFileSync(path.join(resultsDir, '.partial.tmp'), 'partial');
  const store = createResultStore({
    resultsDir,
    ttlMs: 100,
    maxResults: 2,
    maxDiskBytes: 16,
    now: () => timestamp,
  });
  assert.deepEqual(fs.readdirSync(resultsDir), []);

  const saved = await store.save(Buffer.from('%PDF-result'));
  const preview = store.resolve(saved.previewToken);
  assert.equal(preview.kind, 'preview');
  assert.equal(store.resolve(saved.previewToken).kind, 'preview');
  assert.equal(store.resolve(saved.downloadToken).kind, 'download');
  assert.equal(store.resolve(saved.downloadToken).kind, 'download');
  assert.equal(fs.statSync(preview.filePath).mode & 0o777, 0o600);

  timestamp += 101;
  assert.equal(store.resolve(saved.previewToken), null);
  await Promise.all([store.cleanup(), store.cleanup()]);
  assert.deepEqual(fs.readdirSync(resultsDir), []);
  assert.deepEqual(store.stats(), {
    count: 0,
    diskBytes: 0,
    pendingCount: 0,
    pendingBytes: 0,
    maxResults: 2,
    maxResultsPerOwner: 2,
    maxDiskBytes: 16,
    maxDiskBytesPerOwner: 16,
  });
});

test('result capabilities survive restart and remain valid for the full TTL', async () => {
  let timestamp = 8000;
  const resultsDir = makeTempDir();
  const options = {
    resultsDir,
    ttlMs: 1000,
    maxResults: 2,
    maxDiskBytes: 32,
    now: () => timestamp,
  };
  const firstStore = createResultStore(options);
  const saved = await firstStore.save(Buffer.from('%PDF-restart'), 'Договор.v2-signed.pdf');
  firstStore.close();

  const restoredStore = createResultStore(options);
  assert.equal(restoredStore.resolve(saved.previewToken).kind, 'preview');
  assert.equal(restoredStore.resolve(saved.previewToken).downloadName, 'Договор.v2-signed.pdf');
  assert.equal(restoredStore.resolve(saved.downloadToken).kind, 'download');
  timestamp += 999;
  assert.equal(restoredStore.resolve(saved.previewToken).kind, 'preview');
  assert.equal(restoredStore.resolve(saved.downloadToken).kind, 'download');

  timestamp += 1;
  assert.equal(restoredStore.resolve(saved.previewToken), null);
  await restoredStore.cleanup();
  assert.deepEqual(fs.readdirSync(resultsDir), []);
  restoredStore.close();
});

test('concurrent result writes reserve capacity before touching disk', async () => {
  const resultsDir = makeTempDir();
  const store = createResultStore({
    resultsDir,
    ttlMs: 1000,
    maxResults: 1,
    maxDiskBytes: 8,
  });
  const first = store.save(Buffer.alloc(8));
  await assert.rejects(
    store.save(Buffer.alloc(1)),
    (error) => error instanceof StorageLimitError && error.code === 'RESULT_COUNT_LIMIT',
  );
  await first;
  assert.equal(store.stats().count, 1);
  assert.equal(store.stats().pendingCount, 0);
});

test('result store rejects aggregate disk and result-count overflow', async () => {
  const resultsDir = makeTempDir();
  const store = createResultStore({
    resultsDir,
    ttlMs: 1000,
    maxResults: 1,
    maxDiskBytes: 8,
  });
  await assert.rejects(
    store.save(Buffer.alloc(9)),
    (error) => error instanceof StorageLimitError && error.code === 'RESULT_DISK_LIMIT',
  );
  await store.save(Buffer.alloc(8));
  await assert.rejects(
    store.save(Buffer.alloc(1)),
    (error) => error instanceof StorageLimitError && error.code === 'RESULT_COUNT_LIMIT',
  );
});

test('server rejects a result directory placed inside the public web root', () => {
  const projectRoot = path.resolve(__dirname, '..');
  const result = spawnSync(process.execPath, ['src/server.js'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      RESULTS_DIR: path.join(projectRoot, 'public', 'generated'),
    },
    encoding: 'utf8',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /RESULTS_DIR must be outside the public web root/);
});

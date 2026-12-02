import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createStore } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { attentionSnapshot, retryAttentionReview } from '../server/attention.js';

async function fixture(t, status = 'failed') {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'review-studio-bulk-retry-'));
  const store = createStore(dir);
  store.db.prepare('INSERT INTO repos(id,path) VALUES (?,?)').run('owner/repo', dir);
  const engine = new Engine(store);
  const pr = {
    number: 1,
    title: 'Retry fixture',
    state: 'OPEN',
    headRefOid: 'a'.repeat(40),
    baseRefName: 'main',
    url: 'https://github.com/owner/repo/pull/1',
  };
  engine.upsert('owner/repo', pr);
  const id = store.enqueue('owner/repo#1', 'Keep this focus');
  store.db
    .prepare('UPDATE jobs SET status=?,error=?,retry_at=?,recovery_pending=1 WHERE id=?')
    .run(
      status,
      'Provider limit',
      status === 'queued' ? new Date(Date.now() + 600000).toISOString() : null,
      id,
    );
  engine.fetchPR = async () => ({ ...pr });
  t.after(() => {
    store.db.close();
    return rm(dir, { recursive: true, force: true });
  });
  return { store, engine, pr, id };
}

test('bulk retry handles failed and delayed reviews with selected provider and fresh budget', async (t) => {
  for (const status of ['failed', 'queued'])
    await t.test(status, async (t) => {
      const { store, engine, id, pr } = await fixture(t, status);
      store.set('reviewProvider', 'codex');
      engine.fetchPR = async () => ({ ...pr, headRefOid: 'b'.repeat(40) });
      assert.equal(attentionSnapshot(store, {}).items[0].retryable, true);
      const result = await retryAttentionReview(store, engine, id);
      assert.equal(result.status, 'queued');
      assert.notEqual(result.id, id);
      const job = store.job(result.id);
      assert.equal(job.provider, 'codex');
      assert.equal(job.sha, 'b'.repeat(40));
      assert.equal(job.instructions, 'Keep this focus');
      assert.equal(job.retry_count, 0);
      assert.equal(job.retry_at, null);
      assert.equal(store.get('paused'), true);
      assert.equal(store.job(id).recovery_pending, 0);
      assert.equal(attentionSnapshot(store, {}).items.length, 0);
      assert.equal((await retryAttentionReview(store, engine, id)).status, 'skipped');
      assert.equal(store.db.prepare('SELECT COUNT(*) n FROM jobs').get().n, 2);
    });
});

test('bulk retry excludes publishing, approval, active, cancelled and superseded reviews', async (t) => {
  for (const status of ['publish_failed', 'published', 'awaiting_approval', 'running', 'cancelled'])
    await t.test(status, async (t) => {
      const { store, engine, id } = await fixture(t, status);
      engine.fetchPR = () => {
        throw Error('Must not call GitHub');
      };
      assert.equal((await retryAttentionReview(store, engine, id)).status, 'skipped');
      assert.ok(!attentionSnapshot(store, {}).items.some((item) => item.retryable));
    });
  const { store, engine, id } = await fixture(t);
  store.enqueue('owner/repo#1');
  assert.equal((await retryAttentionReview(store, engine, id)).status, 'skipped');
});

test('bulk retry checks live closed and draft states before queueing', async (t) => {
  for (const change of [{ state: 'CLOSED' }, { state: 'MERGED' }, { isDraft: true }])
    await t.test(JSON.stringify(change), async (t) => {
      const { store, engine, id, pr } = await fixture(t);
      engine.fetchPR = async () => ({ ...pr, ...change });
      assert.equal((await retryAttentionReview(store, engine, id)).status, 'skipped');
      assert.equal(store.db.prepare('SELECT COUNT(*) n FROM jobs').get().n, 1);
    });
});

test('bulk retry revalidates after I/O and never duplicates a recovery or ignores cancellation', async (t) => {
  for (const race of ['recovery', 'cancel', 'disable', 'shutdown'])
    await t.test(race, async (t) => {
      const { store, engine, id, pr } = await fixture(t);
      engine.fetchPR = async () => {
        if (race === 'recovery')
          store.db.prepare("UPDATE jobs SET status='queued',retry_at=NULL WHERE id=?").run(id);
        if (race === 'cancel')
          store.db.prepare("UPDATE jobs SET status='cancelled' WHERE id=?").run(id);
        if (race === 'disable') store.db.prepare('UPDATE repos SET enabled=0').run();
        if (race === 'shutdown') engine.closing = true;
        return pr;
      };
      assert.equal((await retryAttentionReview(store, engine, id)).status, 'skipped');
      assert.equal(store.db.prepare('SELECT COUNT(*) n FROM jobs').get().n, 1);
    });
});

test('failed bulk retry preserves existing job when GitHub or queue creation fails', async (t) => {
  const { store, engine, id, pr } = await fixture(t, 'queued');
  engine.fetchPR = async () => {
    throw Error('HTTP 503');
  };
  await assert.rejects(retryAttentionReview(store, engine, id), /503/);
  assert.equal(store.job(id).status, 'queued');
  engine.fetchPR = async () => pr;
  store.db.prepare('UPDATE repos SET path=?').run('/missing-review-studio-fixture');
  await assert.rejects(retryAttentionReview(store, engine, id), /missing/);
  assert.equal(store.job(id).status, 'queued');
  assert.ok(store.job(id).retry_at);
});

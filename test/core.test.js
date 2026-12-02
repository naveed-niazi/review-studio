import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { run, parsePR, remoteRepo, claudeResult } from '../server/process.js';
import { codexArgs, codexResult } from '../server/providers.js';
import { renderChecks, validateChecks } from '../server/rules.js';

const a = 'a'.repeat(40),
  b = 'b'.repeat(40);
const result =
  '**Verdict: LGTM**\n\n**Action:** No changes needed.\n\nNo actionable findings. Tests were not executed.';
const output = JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result,
  total_cost_usd: 0.12,
});
async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'review-studio-test-')),
    repoPath = path.join(dir, 'repo');
  await mkdir(repoPath);
  const s = createStore(path.join(dir, 'data'));
  s.db.prepare('INSERT INTO repos (id,path) VALUES (?,?)').run('owner/repo', repoPath);
  const e = new Engine(s);
  e.upsert('owner/repo', {
    number: 1,
    title: 'Feature one',
    headRefOid: a,
    url: 'https://github.com/owner/repo/pull/1',
    author: { login: 'developer' },
    state: 'OPEN',
  });
  t.after(async () => {
    s.db.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, repoPath, s, e };
}
function fakeCommands({
  head = a,
  author = 'developer',
  state = 'OPEN',
  isDraft = false,
  resultOutput = output,
  failPost = false,
  existing = [],
  onClaude = () => {},
  onCodex = () => {},
  codexOutput = codexStream(),
} = {}) {
  const calls = [];
  const command = async (cmd, args, opts = {}) => {
    calls.push({ cmd, args, opts });
    if (cmd === 'gh') {
      if (args[0] === 'pr')
        return JSON.stringify({
          number: 1,
          title: 'Feature one',
          headRefOid: head,
          baseRefOid: b,
          baseRefName: 'main',
          url: 'https://github.com/owner/repo/pull/1',
          state,
          isDraft,
          author: { login: author },
          reviews: [],
          comments: [],
        });
      if (args[1] === 'user') return JSON.stringify({ login: 'reviewer' });
      if (args.includes('POST')) {
        if (failPost) throw new Error('HTTP 502');
        return JSON.stringify({
          html_url: 'https://github.com/owner/repo/pull/1#pullrequestreview-1',
        });
      }
      return JSON.stringify([existing]);
    }
    if (cmd === 'git') {
      if (args.includes('get-url')) return 'git@github.com:owner/repo.git';
      if (args.includes('rev-parse')) return head;
      if (args.includes('diff')) {
        if (opts.outputFile) await writeFile(opts.outputFile, '+export const changed = true;');
        return opts.outputFile ? '' : '+export const changed = true;';
      }
      return '';
    }
    if (cmd === 'codex') {
      await onCodex(opts);
      return codexOutput;
    }
    if (cmd === 'claude') {
      await onClaude(opts);
      return resultOutput;
    }
    throw new Error('Unexpected command ' + cmd);
  };
  return { command, calls };
}
async function drain(e) {
  await e.tick();
  await Promise.all([...e.running.values()].map((c) => c.promise));
}

test('PR input parsing rejects ambiguous or command-like targets', () => {
  assert.deepEqual(parsePR('https://github.com/owner/repo/pull/45/files'), {
    repo: 'owner/repo',
    number: 45,
  });
  assert.deepEqual(parsePR('owner/repo#8'), { repo: 'owner/repo', number: 8 });
  for (const input of [
    'https://evil.com/owner/repo/pull/1',
    'owner/repo#0',
    '../..#2',
    'owner/..#1',
    '--owner/repo#1',
    '--help',
    'owner/repo#1; rm -rf /',
    'https://github.com.evil.com/o/r/pull/1',
  ])
    assert.throws(() => parsePR(input));
  assert.equal(remoteRepo('git@github.com:owner/repo.git'), 'owner/repo');
  assert.equal(remoteRepo('https://github.com/owner/repo.git'), 'owner/repo');
  assert.equal(remoteRepo('https://evil.com/owner/repo.git'), undefined);
});
test('Claude success requires a real successful result and valid verdict', () => {
  assert.equal(claudeResult(output).text, result);
  assert.match(
    claudeResult(
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: '**Verdict: LGTM** — safe to merge.\n\n**Action:** Merge.',
      }),
    ).text,
    /^\*\*Verdict: LGTM\*\* — safe to merge/,
  );
  for (const value of [
    '',
    'Failed to authenticate',
    JSON.stringify({
      type: 'result',
      subtype: 'error',
      is_error: true,
      result: 'OAuth expired',
    }),
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      result: 'Looks fine',
    }),
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      result,
      permission_denials: [{ tool_name: 'Read' }],
    }),
  ])
    assert.throws(() => claudeResult(value));
});
test('queue is deduplicated and reorder validates full current membership', async (t) => {
  const { s, e } = await fixture(t);
  const one = s.enqueue('owner/repo#1', 'Check authentication');
  assert.equal(s.enqueue('owner/repo#1'), one);
  e.upsert('owner/repo', {
    number: 2,
    title: 'Feature two',
    headRefOid: b,
    url: 'https://github.com/owner/repo/pull/2',
  });
  const two = s.enqueue('owner/repo#2');
  s.reorder([two, one]);
  assert.deepEqual(
    s.db
      .prepare("SELECT id FROM jobs WHERE status='queued' ORDER BY position")
      .all()
      .map((j) => j.id),
    [two, one],
  );
  assert.throws(() => s.reorder([one]));
  assert.throws(() => s.reorder([one, one]));
  assert.deepEqual(
    s.db
      .prepare("SELECT id FROM jobs WHERE status='queued' ORDER BY position")
      .all()
      .map((j) => j.id),
    [two, one],
  );
});
test('review snapshots global and repo checks, instructions and policy at enqueue', async (t) => {
  const { s } = await fixture(t);
  s.set('publishPolicy', 'automatic');
  s.set('checks', {
    tests: true,
    analytics: false,
    security: true,
    compatibility: false,
  });
  s.set('instructions', 'Global rule');
  s.db
    .prepare('UPDATE repos SET instructions=?,checks=?')
    .run('Repository rule', JSON.stringify({ analytics: true, tests: false }));
  const id = s.enqueue('owner/repo#1', 'Focus');
  s.set('publishPolicy', 'approval');
  s.set('instructions', 'Changed');
  const job = s.job(id),
    config = JSON.parse(job.config);
  assert.equal(job.policy, 'automatic');
  assert.equal(config.instructions, 'Global rule');
  assert.equal(config.repoInstructions, 'Repository rule');
  assert.deepEqual(config.checks, {
    tests: false,
    analytics: true,
    security: true,
    compatibility: false,
  });
});
test('read-only review succeeds locally and never publishes in approval mode', async (t) => {
  const { s } = await fixture(t);
  const f = fakeCommands();
  const e = new Engine(s, { command: f.command });
  s.set('paused', false);
  const id = s.enqueue('owner/repo#1', 'Check permissions');
  await drain(e);
  const job = s.job(id);
  assert.equal(job.status, 'awaiting_approval');
  assert.equal(job.result, result);
  assert.equal(job.cost, 0.12);
  assert.equal(job.worktree, null);
  assert.ok(!f.calls.some((c) => c.args.includes('POST')));
  const claude = f.calls.find((c) => c.cmd === 'claude');
  assert.ok(claude.args.includes('--safe-mode'));
  assert.ok(claude.args.includes('Read,Grep,Glob'));
  assert.ok(!claude.args.includes('Bash'));
  assert.match(claude.opts.input, /Check permissions/);
  assert.match(claude.opts.input, /Tests accompany feature/);
});
test('stale HEAD fails before Claude and does not publish', async (t) => {
  const { s } = await fixture(t);
  const f = fakeCommands({ head: b });
  const e = new Engine(s, { command: f.command });
  s.set('paused', false);
  const id = s.enqueue('owner/repo#1');
  await drain(e);
  assert.equal(s.job(id).status, 'failed');
  assert.match(s.job(id).error, /changed after/);
  assert.ok(!f.calls.some((c) => c.cmd === 'claude'));
});
test('authentication error holds the remaining queue without changing manual pause', async (t) => {
  const { s } = await fixture(t);
  const f = fakeCommands({
    resultOutput: JSON.stringify({
      type: 'result',
      subtype: 'error',
      is_error: true,
      result: 'OAuth token expired',
    }),
  });
  let issue;
  const e = new Engine(s, {
    command: f.command,
    canRun: () => !issue,
    reportFailure: (error, provider) => {
      issue = { error, provider };
    },
  });
  s.set('paused', false);
  const id = s.enqueue('owner/repo#1');
  await drain(e);
  assert.equal(s.job(id).status, 'failed');
  assert.equal(s.get('paused'), false);
  assert.equal(issue.provider, 'claude');
  assert.match(issue.error.message, /expired/);
  const next = s.enqueue('owner/repo#1');
  await drain(e);
  assert.equal(s.job(next).status, 'queued');
});
test('auto publishing is a separate operation pinned to reviewed commit', async (t) => {
  const { s } = await fixture(t);
  s.set('publishPolicy', 'automatic');
  s.set('paused', false);
  const f = fakeCommands();
  const e = new Engine(s, { command: f.command });
  const id = s.enqueue('owner/repo#1');
  await drain(e);
  assert.equal(s.job(id).status, 'published');
  const post = f.calls.find((c) => c.args.includes('POST'));
  const body = JSON.parse(post.opts.input);
  assert.equal(body.commit_id, a);
  assert.equal(body.event, 'COMMENT');
  assert.match(body.body, new RegExp(`review-studio:${id}`));
});
test('publishing failure retains result and retries reconcile by idempotency marker', async (t) => {
  const { s } = await fixture(t);
  const id = s.enqueue('owner/repo#1');
  s.db.prepare("UPDATE jobs SET status='awaiting_approval',result=? WHERE id=?").run(result, id);
  const failing = new Engine(s, {
    command: fakeCommands({ failPost: true }).command,
  });
  await failing.publish(id);
  assert.equal(s.job(id).status, 'publish_failed');
  assert.equal(s.job(id).result, result);
  const f = fakeCommands({
    existing: [
      {
        body: `${result}\n<!-- review-studio:${id} -->`,
        html_url: 'https://github.com/existing',
      },
    ],
  });
  await new Engine(s, { command: f.command }).publish(id);
  assert.equal(s.job(id).status, 'published');
  assert.ok(!f.calls.some((c) => c.args.includes('POST')));
});
test('publishing refuses stale commits, and duplicate concurrent requests', async (t) => {
  const { s } = await fixture(t);
  const id = s.enqueue('owner/repo#1');
  s.db.prepare("UPDATE jobs SET status='awaiting_approval',result=? WHERE id=?").run(result, id);
  const f = fakeCommands({ head: b });
  await new Engine(s, { command: f.command }).publish(id);
  assert.equal(s.job(id).status, 'publish_failed');
  assert.ok(!f.calls.some((c) => c.args.includes('POST')));
  s.db.prepare("UPDATE jobs SET status='awaiting_approval' WHERE id=?").run(id);
  const f2 = fakeCommands();
  const e = new Engine(s, { command: f2.command });
  const results = await Promise.allSettled([e.publish(id), e.publish(id)]);
  assert.equal(results.filter((r) => r.status === 'rejected').length, 1);
  assert.equal(f2.calls.filter((c) => c.args.includes('POST')).length, 1);
});
test('pause prevents jobs starting; cancellation prevents successful completion', async (t) => {
  const { s } = await fixture(t);
  const id = s.enqueue('owner/repo#1');
  let release;
  const pending = new Promise((r) => (release = r));
  const f = fakeCommands({ onClaude: () => pending });
  const e = new Engine(s, { command: f.command });
  await e.tick();
  assert.equal(s.job(id).status, 'queued');
  s.set('paused', false);
  await e.tick();
  e.cancel(id);
  release();
  await Promise.all([...e.running.values()].map((c) => c.promise));
  assert.equal(s.job(id).status, 'cancelled');
  assert.equal(s.job(id).result, null);
});
test('process runner handles cancellation, output limits, and nonzero exits', async () => {
  assert.equal(await run(process.execPath, ['-e', 'process.stdout.write("ok")']), 'ok');
  await assert.rejects(run(process.execPath, ['-e', 'process.exit(3)']), /exited 3/);
  await assert.rejects(
    run(process.execPath, ['-e', 'console.log("x".repeat(10000))'], {
      maxBytes: 100,
    }),
    /exceeded/,
  );
  const c = new AbortController();
  const task = run(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], {
    signal: c.signal,
  });
  c.abort();
  await assert.rejects(task, /Cancelled/);
});
test('rule validation preserves explicit overrides', () => {
  assert.match(renderChecks({ analytics: true }), /Analytics accompany/);
  assert.doesNotMatch(renderChecks({ analytics: true }), /Tests accompany/);
  assert.throws(() => validateChecks({ unknown: true }));
  assert.throws(() => validateChecks({ tests: 'yes' }));
});
test('database restart preserves queue and converts interrupted runs into actionable failures', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'review-studio-restart-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let s = createStore(dir);
  s.db.prepare('INSERT INTO repos (id,path) VALUES (?,?)').run('o/r', dir);
  new Engine(s).upsert('o/r', {
    number: 1,
    title: 'test',
    headRefOid: a,
    url: 'https://github.com/o/r/pull/1',
  });
  const id = s.enqueue('o/r#1');
  s.db.prepare("UPDATE jobs SET status='running' WHERE id=?").run(id);
  s.db.close();
  s = createStore(dir);
  assert.equal(s.job(id).status, 'failed');
  assert.match(s.job(id).error, /App stopped/);
  s.db.close();
});
test('real Git worktree keeps the original checkout unchanged and cleans up', async (t) => {
  const { dir, repoPath, s } = await fixture(t);
  await run('git', ['init', '-b', 'main', repoPath]);
  await run('git', ['-C', repoPath, 'config', 'user.email', 'test@example.invalid']);
  await run('git', ['-C', repoPath, 'config', 'user.name', 'Review Studio Test']);
  await writeFile(path.join(repoPath, 'feature.js'), 'export const value = 1;\n');
  await run('git', ['-C', repoPath, 'add', '.']);
  await run('git', ['-C', repoPath, 'commit', '-m', 'Base']);
  const base = await run('git', ['-C', repoPath, 'rev-parse', 'HEAD']);
  await run('git', ['-C', repoPath, 'checkout', '-b', 'feature']);
  await writeFile(path.join(repoPath, 'feature.js'), 'export const value = 2;\n');
  await run('git', ['-C', repoPath, 'commit', '-am', 'Feature']);
  const head = await run('git', ['-C', repoPath, 'rev-parse', 'HEAD']);
  const remote = path.join(dir, 'remote.git');
  await run('git', ['clone', '--bare', repoPath, remote]);
  await run('git', ['--git-dir', remote, 'update-ref', 'refs/pull/1/head', head]);
  await run('git', ['-C', repoPath, 'remote', 'add', 'origin', remote]);
  await run('git', ['-C', repoPath, 'checkout', 'main']);
  await writeFile(path.join(repoPath, 'untracked.txt'), 'Keep this');
  let reviewed = false;
  const command = async (cmd, args, opts) => {
    if (cmd === 'gh')
      return JSON.stringify({
        number: 1,
        title: 'Real worktree',
        headRefOid: head,
        baseRefOid: base,
        state: 'OPEN',
        url: 'https://github.com/owner/repo/pull/1',
      });
    if (cmd === 'git' && args.includes('get-url')) return 'git@github.com:owner/repo.git';
    if (cmd === 'codex') {
      await onCodex(opts);
      return codexOutput;
    }
    if (cmd === 'claude') {
      assert.equal(
        await readFile(path.join(opts.cwd, 'feature.js'), 'utf8'),
        'export const value = 2;\n',
      );
      reviewed = true;
      return output;
    }
    return run(cmd, args, opts);
  };
  const e = new Engine(s, { command });
  e.upsert('owner/repo', {
    number: 1,
    title: 'Real worktree',
    headRefOid: head,
    url: 'https://github.com/owner/repo/pull/1',
  });
  s.set('paused', false);
  const id = s.enqueue('owner/repo#1');
  await drain(e);
  assert.equal(s.job(id).status, 'awaiting_approval', s.job(id).error);
  assert.ok(reviewed);
  assert.equal(
    await readFile(path.join(repoPath, 'feature.js'), 'utf8'),
    'export const value = 1;\n',
  );
  assert.equal(await readFile(path.join(repoPath, 'untracked.txt'), 'utf8'), 'Keep this');
  assert.equal(
    (await run('git', ['-C', repoPath, 'worktree', 'list', '--porcelain'])).split('worktree ')
      .length,
    2,
  );
});
test('scheduler respects concurrency and explicit queue order', async (t) => {
  const { s, e: seed } = await fixture(t);
  for (const n of [2, 3])
    seed.upsert('owner/repo', {
      number: n,
      title: `Feature ${n}`,
      headRefOid: a,
      url: `https://github.com/owner/repo/pull/${n}`,
    });
  const ids = [1, 2, 3].map((n) => s.enqueue(`owner/repo#${n}`));
  s.reorder([ids[2], ids[0], ids[1]]);
  s.set('concurrency', 2);
  s.set('paused', false);
  let release;
  const waiting = new Promise((r) => (release = r));
  const fake = fakeCommands({ onClaude: () => waiting });
  const e = new Engine(s, { command: fake.command });
  await e.tick();
  assert.equal(e.running.size, 2);
  assert.equal(s.job(ids[2]).status, 'running');
  assert.equal(s.job(ids[0]).status, 'running');
  assert.equal(s.job(ids[1]).status, 'queued');
  s.set('paused', true);
  release();
  await Promise.all([...e.running.values()].map((c) => c.promise));
  await e.tick();
  assert.equal(s.job(ids[1]).status, 'queued');
});
test('automatic discovery skips drafts, reviewed commits and failed jobs', async (t) => {
  const { s } = await fixture(t);
  s.set('autoQueue', true);
  const make = (n) => ({
    number: n,
    title: `PR ${n}`,
    headRefOid: a,
    url: `https://github.com/owner/repo/pull/${n}`,
    updatedAt: new Date().toISOString(),
  });
  const e = new Engine(s, {
    command: async () => JSON.stringify([make(1), { ...make(2), isDraft: true }, make(3), make(4)]),
  });
  e.upsert('owner/repo', make(4));
  const failed = s.enqueue('owner/repo#4');
  s.db.prepare("UPDATE jobs SET status='failed' WHERE id=?").run(failed);
  e.upsert('owner/repo', make(3));
  const published = s.enqueue('owner/repo#3');
  s.db.prepare("UPDATE jobs SET status='published' WHERE id=?").run(published);
  await e.sync();
  const jobs = s.db.prepare("SELECT pr_id FROM jobs WHERE status='queued'").all();
  assert.deepEqual(
    jobs.map((j) => j.pr_id),
    ['owner/repo#1'],
  );
  await e.sync();
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 3);
});
test('blocking findings request changes only on another author’s PR', async (t) => {
  const { s } = await fixture(t);
  const id = s.enqueue('owner/repo#1');
  const blocking = '**Verdict: BLOCKING**\n**Action:** Fix the regression.';
  for (const author of ['developer', 'reviewer']) {
    s.db
      .prepare("UPDATE jobs SET status='awaiting_approval',result=? WHERE id=?")
      .run(blocking, id);
    const fake = fakeCommands({ author });
    await new Engine(s, { command: fake.command }).publish(id);
    const post = fake.calls.find((c) => c.args.includes('POST'));
    assert.equal(
      JSON.parse(post.opts.input).event,
      author === 'reviewer' ? 'COMMENT' : 'REQUEST_CHANGES',
    );
  }
});
test('transient GitHub reads retry, but publishing writes never blindly retry', async (t) => {
  const { s } = await fixture(t);
  let calls = 0;
  const e = new Engine(s, {
    command: async () => {
      calls++;
      if (calls < 3) throw new Error('HTTP 502: Bad Gateway');
      return '{"ok":true}';
    },
  });
  assert.deepEqual(await e.gh(['api', 'user']), { ok: true });
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(e.gh(['api', 'repos/o/r/pulls/1/reviews', '--method', 'POST']), /502/);
  assert.equal(calls, 1);
});
test('commit-age discovery ignores recent comments on old code and caches commit dates', async (t) => {
  const { s } = await fixture(t);
  s.set('autoQueue', true);
  s.set('ageBasis', 'commit');
  let gitReads = 0;
  const make = (n, sha) => ({
    number: n,
    title: `PR ${n}`,
    headRefOid: sha,
    url: `https://github.com/owner/repo/pull/${n}`,
    updatedAt: new Date().toISOString(),
  });
  const e = new Engine(s, {
    command: async (cmd, args) => {
      if (cmd === 'git') {
        gitReads++;
        if (args.at(-1) === b) throw Error('not local');
        return '2020-01-01T00:00:00Z';
      }
      if (args[0] === 'api')
        return JSON.stringify({
          commit: { committer: { date: new Date().toISOString() } },
        });
      return JSON.stringify([make(1, a), make(2, b)]);
    },
  });
  await e.sync();
  assert.deepEqual(
    s.db
      .prepare('SELECT pr_id FROM jobs')
      .all()
      .map((j) => j.pr_id),
    ['owner/repo#2'],
  );
  assert.equal(gitReads, 2);
  await e.sync();
  assert.equal(gitReads, 2);
});
test('default model preserves Claude CLI selection', async (t) => {
  const { s } = await fixture(t);
  s.set('model', 'default');
  s.set('paused', false);
  const id = s.enqueue('owner/repo#1');
  const f = fakeCommands();
  await drain(new Engine(s, { command: f.command }));
  assert.equal(s.job(id).status, 'awaiting_approval');
  assert.ok(!f.calls.find((c) => c.cmd === 'claude').args.includes('--model'));
});
test('completed reviews tolerate introductions and titles without losing content', () => {
  for (const prefix of [
    "I've reviewed the PR context, the full diff, and the relevant source in the checkout. Here's my review.\n\n---\n\n",
    '## Review of owner/repo#1 @ `abc123`\n\n',
  ]) {
    for (const verdict of ['LGTM', 'BLOCKING', 'NON-BLOCKING', 'NON-BLOCKING BUT FIX']) {
      const body = `**Verdict: ${verdict}**\n\n**Action:** Check findings.\n\n- src/auth.js:12: Concrete finding.`;
      const parsed = claudeResult(
        JSON.stringify({
          type: 'result',
          subtype: 'success',
          result: prefix + body,
        }),
      );
      assert.ok(parsed.text.startsWith(`**Verdict: ${verdict}**`));
      assert.ok(parsed.text.includes(prefix.trim()));
      assert.ok(parsed.text.includes('src/auth.js:12: Concrete finding.'));
    }
  }
});
test('verdict normalization rejects ambiguous, quoted, fenced or unsuccessful responses', () => {
  for (const text of [
    'Example:\n\n```markdown\n' + result + '\n```',
    '> **Verdict: LGTM**',
    '**Verdict: LGTM**\n\n**Verdict: BLOCKING**',
    'There is no review verdict.',
  ])
    assert.throws(
      () => claudeResult(JSON.stringify({ type: 'result', subtype: 'success', result: text })),
      /unambiguous/,
    );
  assert.throws(() =>
    claudeResult(
      JSON.stringify({
        type: 'result',
        subtype: 'error',
        result: 'Intro\n\n' + result,
      }),
    ),
  );
  assert.throws(
    () =>
      claudeResult(
        JSON.stringify({
          type: 'result',
          subtype: 'success',
          permission_denials: [{ tool_name: 'Read' }],
          result: 'Intro\n\n' + result,
        }),
      ),
    /required tools/,
  );
});
test('raw Claude output survives worktree and context cleanup after validation fails', async (t) => {
  const { s } = await fixture(t);
  s.set('paused', false);
  const invalid = JSON.stringify({
    type: 'result',
    subtype: 'success',
    result: 'Incomplete review without a verdict.',
  });
  const f = fakeCommands({ resultOutput: invalid });
  const id = s.enqueue('owner/repo#1');
  await drain(new Engine(s, { command: f.command }));
  assert.equal(s.job(id).status, 'failed');
  assert.equal(await readFile(path.join(s.dir, 'responses', `${id}.jsonl`), 'utf8'), invalid);
  await assert.rejects(readFile(path.join(s.dir, 'context', id, 'pr.json')), /ENOENT/);
  assert.ok(!f.calls.some((c) => c.args.includes('POST')));
});

test('fresh installation has no repository data and requires explicit review activation', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'review-studio-fresh-'));
  const store = createStore(dir);
  t.after(async () => {
    store.db.close();
    await rm(dir, { recursive: true, force: true });
  });
  for (const table of ['repos', 'prs', 'jobs', 'events'])
    assert.equal(store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0);
  assert.equal(store.get('templates'), undefined);
  assert.equal(store.settings().paused, true);
  assert.equal(store.settings().autoQueue, false);
  assert.equal(store.settings().publishPolicy, 'approval');
  assert.equal(store.settings().onboardingComplete, false);
});

test('transient review retry preserves identity/config and waits; manual pause still takes priority', async (t) => {
  const { s } = await fixture(t);
  let time = Date.now(),
    attempts = 0;
  const f = fakeCommands({
    onClaude: () => {
      if (++attempts === 1) throw new Error('API Error: 529 overloaded');
    },
  });
  const e = new Engine(s, { command: f.command, clock: () => time, random: () => 0 });
  s.set('paused', false);
  const id = s.enqueue('owner/repo#1', 'Original instructions'),
    original = s.job(id);
  await drain(e);
  assert.equal(s.job(id).status, 'queued');
  assert.equal(s.job(id).retry_count, 1);
  assert.equal(s.job(id).failure_kind, 'service');
  assert.equal(Date.parse(s.job(id).retry_at), time + 15000);
  await drain(e);
  assert.equal(attempts, 1);
  time += 15000;
  s.set('paused', true);
  await drain(e);
  assert.equal(attempts, 1);
  s.set('paused', false);
  await drain(e);
  assert.equal(attempts, 2);
  assert.equal(s.job(id).status, 'awaiting_approval');
  assert.equal(s.job(id).sha, original.sha);
  assert.equal(s.job(id).config, original.config);
  const paths = f.calls
    .filter((c) => c.cmd === 'git' && c.args.includes('worktree') && c.args.includes('add'))
    .map((c) => c.args.join(' '));
  assert.equal(paths.length, 2);
  assert.notEqual(paths[0], paths[1]);
});

test('automatic reviews stop after three retries and cancellation prevents a waiting retry', async (t) => {
  const { s } = await fixture(t);
  let time = Date.now(),
    attempts = 0;
  const f = fakeCommands({
    onClaude: () => {
      attempts++;
      throw new Error('API Error: 503');
    },
  });
  const e = new Engine(s, { command: f.command, clock: () => time, random: () => 0 });
  s.set('paused', false);
  const id = s.enqueue('owner/repo#1');
  for (let i = 0; i < 4; i++) {
    await drain(e);
    if (i < 3) time = Date.parse(s.job(id).retry_at);
  }
  assert.equal(attempts, 4);
  assert.equal(s.job(id).status, 'failed');
  assert.equal(s.job(id).retry_count, 3);
  assert.equal(s.get('paused'), false);
  await drain(e);
  assert.equal(attempts, 4);
  const cancelled = s.enqueue('owner/repo#1');
  await drain(e);
  await e.cancel(cancelled);
  time += 600000;
  await drain(e);
  assert.equal(s.job(cancelled).status, 'cancelled');
  assert.equal(attempts, 5);
});

test('retry deadline survives store reopening and an updated PR fails before another Claude call', async (t) => {
  const { s, dir } = await fixture(t);
  let time = Date.now();
  const f = fakeCommands({
    onClaude: () => {
      throw new Error('API Error: 503');
    },
  });
  s.set('paused', false);
  const id = s.enqueue('owner/repo#1');
  await drain(new Engine(s, { command: f.command, clock: () => time, random: () => 0 }));
  const stored = s.job(id);
  const reopened = createStore(path.join(dir, 'data'));
  try {
    assert.equal(reopened.job(id).retry_at, stored.retry_at);
    assert.equal(reopened.job(id).retry_count, 1);
    const changed = fakeCommands({ head: b });
    const engine = new Engine(reopened, { command: changed.command, clock: () => time });
    await drain(engine);
    assert.equal(changed.calls.length, 0);
    time = Date.parse(stored.retry_at);
    await drain(engine);
    assert.equal(reopened.job(id).status, 'failed');
    assert.match(reopened.job(id).error, /changed after/);
    assert.ok(!changed.calls.some((c) => c.cmd === 'claude'));
  } finally {
    reopened.db.close();
  }
});

function failedJob(s, error = 'claude timed out after 30 minutes') {
  s.set('paused', false);
  const id = s.enqueue('owner/repo#1', 'Keep this focus');
  s.db
    .prepare("UPDATE jobs SET status='failed',error=?,finished_at=?,retry_count=3 WHERE id=?")
    .run(error, new Date(Date.now() - 3600000).toISOString(), id);
  return id;
}

test('periodic recovery requeues exhausted reviews with original config, then enforces a durable daily budget', async (t) => {
  const { s, dir } = await fixture(t);
  const id = failedJob(s),
    original = s.job(id);
  let time = Date.now();
  const e = new Engine(s, { command: fakeCommands().command, clock: () => time });
  for (let attempt = 1; attempt <= 3; attempt++) {
    await e.recoverFailed();
    assert.equal(s.job(id).status, 'queued');
    assert.equal(s.job(id).recovery_count, attempt);
    assert.equal(s.job(id).config, original.config);
    assert.equal(s.job(id).sha, a);
    assert.equal(s.job(id).instructions, 'Keep this focus');
    s.db
      .prepare("UPDATE jobs SET status='failed',finished_at=? WHERE id=?")
      .run(new Date(time).toISOString(), id);
    time += 300000;
  }
  const reopened = createStore(path.join(dir, 'data'));
  try {
    const restored = new Engine(reopened, { command: fakeCommands().command, clock: () => time });
    await restored.recoverFailed();
    assert.equal(reopened.job(id).status, 'failed');
    assert.equal(reopened.job(id).recovery_count, 3);
    assert.match(reopened.job(id).recovery_note, /Daily recovery limit/);
    time = Date.parse(reopened.job(id).recovery_check_at);
    await restored.recoverFailed();
    assert.equal(reopened.job(id).status, 'queued');
    assert.equal(reopened.job(id).recovery_count, 1);
  } finally {
    reopened.db.close();
  }
});

test('recovery skips merged PRs, replaces stale commits, and waits on drafts', async (t) => {
  for (const state of ['MERGED', 'CLOSED']) {
    const { s } = await fixture(t);
    const id = failedJob(s);
    const f = fakeCommands({ state });
    await new Engine(s, { command: f.command }).recoverFailed();
    assert.equal(s.job(id).status, 'skipped');
    assert.ok(!f.calls.some((c) => c.cmd === 'claude'));
  }
  const { s } = await fixture(t);
  const id = failedJob(s);
  await new Engine(s, { command: fakeCommands({ isDraft: true }).command }).recoverFailed();
  assert.equal(s.job(id).status, 'failed');
  assert.match(s.job(id).recovery_note, /draft/);
  s.db.prepare('UPDATE jobs SET recovery_check_at=NULL WHERE id=?').run(id);
  await new Engine(s, { command: fakeCommands({ head: b }).command }).recoverFailed();
  assert.equal(s.job(id).status, 'skipped');
  const next = s.db.prepare("SELECT * FROM jobs WHERE status='queued'").get();
  assert.equal(next.sha, b);
  assert.equal(next.instructions, 'Keep this focus');
});

test('recovery respects pause, disabled recovery, cancellation, and newer completed work', async (t) => {
  const { s } = await fixture(t);
  const id = failedJob(s);
  const f = fakeCommands(),
    e = new Engine(s, { command: f.command });
  s.set('paused', true);
  await e.recoverFailed();
  assert.equal(f.calls.length, 0);
  s.set('paused', false);
  s.set('autoRetryFailed', false);
  await e.recoverFailed();
  assert.equal(f.calls.length, 0);
  s.set('autoRetryFailed', true);
  const next = s.enqueue('owner/repo#1');
  s.db.prepare("UPDATE jobs SET status='published',result=? WHERE id=?").run(result, next);
  await e.recoverFailed();
  assert.equal(f.calls.length, 0);
  assert.equal(s.job(id).status, 'failed');
});

test('cancelling recovery during its PR check cannot requeue the cancelled job', async (t) => {
  const { s } = await fixture(t);
  const id = failedJob(s);
  let finish;
  const f = fakeCommands();
  const e = new Engine(s, {
    command: async (...args) => {
      await new Promise((resolve) => {
        finish = resolve;
      });
      return f.command(...args);
    },
  });
  const recovery = e.recoverFailed();
  assert.ok(finish);
  e.cancel(id);
  finish();
  await recovery;
  assert.equal(s.job(id).status, 'cancelled');
  assert.equal(s.job(id).recovery_count, 0);
});

test('failed GitHub rechecks do not consume recovery budget or infer that a PR closed', async (t) => {
  const { s } = await fixture(t);
  const id = failedJob(s);
  let reported;
  const e = new Engine(s, {
    command: async () => {
      throw new Error('HTTP 429\nRetry-After: 120');
    },
    reportFailure: (error) => {
      reported = error;
    },
  });
  await e.recoverFailed();
  assert.ok(reported);
  assert.equal(s.job(id).status, 'failed');
  assert.equal(s.job(id).recovery_count, 0);
  assert.equal(s.db.prepare('SELECT state FROM prs').get().state, 'OPEN');
  assert.ok(Date.parse(s.job(id).recovery_check_at) > Date.now());
});

test('a queued PR that merged is skipped rather than reported as a failure', async (t) => {
  const { s } = await fixture(t);
  s.set('paused', false);
  const id = s.enqueue('owner/repo#1');
  const f = fakeCommands({ state: 'MERGED' });
  await drain(new Engine(s, { command: f.command }));
  assert.equal(s.job(id).status, 'skipped');
  assert.ok(!f.calls.some((c) => c.cmd === 'claude'));
});

test('inactivity timeout stops silence but resets with output, independently of the total limit', async () => {
  await assert.rejects(
    run(process.execPath, ['-e', 'setTimeout(()=>{},10000)'], { timeout: 5000, idleTimeout: 500 }),
    /produced no output/,
  );
  const output = await run(
    process.execPath,
    [
      '-e',
      "let n=0;const t=setInterval(()=>{console.log('progress');if(++n===5)clearInterval(t);},200);",
    ],
    { timeout: 5000, idleTimeout: 500 },
  );
  assert.equal(output.split('\n').length, 5);
  await assert.rejects(
    run(process.execPath, ['-e', "setInterval(()=>console.log('progress'),50)"], {
      timeout: 600,
      idleTimeout: 500,
    }),
    /timed out/,
  );
});

test('large output streams to a private file and remains bounded', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'review-studio-stream-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'diff.patch');
  const output = await run(
    process.execPath,
    ['-e', "process.stdout.write('x'.repeat(2*1024*1024))"],
    { outputFile: file, maxBytes: 3 * 1024 * 1024 },
  );
  assert.equal(output, '');
  assert.equal((await readFile(file)).length, 2 * 1024 * 1024);
  await assert.rejects(
    run(process.execPath, ['-e', "process.stdout.write('x'.repeat(2*1024*1024))"], {
      outputFile: path.join(dir, 'too-large.patch'),
      maxBytes: 1024,
    }),
    /output exceeded/,
  );
});

test('app shutdown leaves interrupted work eligible for recovery, while user cancellation stays cancelled', async (t) => {
  const { s } = await fixture(t);
  s.set('paused', false);
  const id = s.enqueue('owner/repo#1');
  let started;
  const ready = new Promise((resolve) => {
    started = resolve;
  });
  const f = fakeCommands({
    onClaude: ({ signal }) =>
      new Promise((_resolve, reject) => {
        started();
        signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true });
      }),
  });
  const e = new Engine(s, { command: f.command });
  await e.tick();
  await ready;
  await e.close();
  assert.equal(s.job(id).status, 'failed');
  assert.equal(s.job(id).failure_kind, 'interrupted');
  assert.equal(s.job(id).recovery_pending, 1);
});

test('explicit cancellation wins when the app quits at the same time', async (t) => {
  const { s } = await fixture(t);
  s.set('paused', false);
  const id = s.enqueue('owner/repo#1');
  let started;
  const ready = new Promise((resolve) => {
    started = resolve;
  });
  const f = fakeCommands({
    onClaude: ({ signal }) =>
      new Promise((_resolve, reject) => {
        started();
        signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true });
      }),
  });
  const e = new Engine(s, { command: f.command });
  await e.tick();
  await ready;
  e.cancel(id);
  await e.close();
  assert.equal(s.job(id).status, 'cancelled');
});

test('Git downloads use a five-minute default and the current setting for queued reviews', async (t) => {
  for (const minutes of [5, 1, 3]) {
    await t.test(`${minutes}-minute downloads`, async (t) => {
      const { s } = await fixture(t);
      assert.equal(s.get('gitFetchTimeoutMinutes'), 5);
      const id = s.enqueue('owner/repo#1');
      // A queued job must pick up a newly saved timeout, including older queued reviews.
      if (minutes !== 5) s.set('gitFetchTimeoutMinutes', minutes);
      const fake = fakeCommands();
      await new Engine(s, { command: fake.command }).review(id, new AbortController().signal);
      const downloads = fake.calls.filter((c) => c.cmd === 'git' && c.args.includes('fetch'));
      assert.equal(downloads.length, 2);
      assert.ok(downloads[0].args.includes('pull/1/head'));
      assert.ok(downloads[1].args.includes(b));
      for (const download of downloads) assert.equal(download.opts.timeout, minutes * 60000);
      assert.equal(s.job(id).status, 'awaiting_approval');
      const reopened = createStore(s.dir);
      try {
        assert.equal(reopened.get('gitFetchTimeoutMinutes'), minutes);
      } finally {
        reopened.db.close();
      }
    });
  }
});

function codexStream(text = result) {
  return [
    { type: 'thread.started', thread_id: 'fixture' },
    { type: 'turn.started' },
    {
      type: 'item.completed',
      item: { type: 'agent_message', phase: 'commentary', text: 'Inspecting changes' },
    },
    { type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text } },
    { type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 40 } },
  ]
    .map((e) => JSON.stringify(e))
    .join('\n');
}

test('Codex requires a completed turn and a valid final review, never a partial response', () => {
  assert.deepEqual(codexResult(codexStream()), { text: result, cost: null });
  assert.equal(codexResult(codexStream().replace('"phase":"final_answer",', '')).text, result);
  for (const output of [
    '',
    'not json',
    codexStream(''),
    codexStream('No verdict'),
    codexStream(result + '\n**Verdict: BLOCKING**'),
    codexStream().split('\n').slice(0, -1).join('\n'),
    codexStream() +
      '\n' +
      JSON.stringify({ type: 'turn.failed', error: { message: 'HTTP 429 limit' } }),
    codexStream() + '\n' + JSON.stringify({ type: 'error', message: 'Disconnected' }),
    codexStream() + '\n' + JSON.stringify({ type: 'turn.started' }),
    codexStream().replace('"phase":"final_answer"', '"phase":"commentary"'),
  ])
    assert.throws(() => codexResult(output));
});

test('Codex reviews use the same checks and policy with isolated read-only execution', async (t) => {
  const { s } = await fixture(t);
  s.set('reviewProvider', 'codex');
  s.set('instructions', 'Preserve unresolved prior findings.');
  const id = s.enqueue('owner/repo#1', 'Check permissions');
  const f = fakeCommands();
  await new Engine(s, { command: f.command }).review(id, new AbortController().signal);
  const job = s.job(id);
  assert.equal(job.status, 'awaiting_approval');
  assert.equal(job.provider, 'codex');
  assert.equal(job.result, result);
  assert.equal(job.cost, null);
  assert.equal(job.worktree, null);
  const call = f.calls.find((c) => c.cmd === 'codex');
  assert.ok(!f.calls.some((c) => c.cmd === 'claude' || c.args.includes('POST')));
  for (const flag of [
    'exec',
    '--json',
    '--ephemeral',
    '--ignore-user-config',
    '--ignore-rules',
    'read-only',
    'approval_policy="never"',
    'project_doc_max_bytes=0',
    'features.hooks=false',
    'features.apps=false',
    'features.plugins=false',
  ])
    assert.ok(call.args.includes(flag), flag);
  assert.ok(!call.args.includes('--model'));
  assert.ok(!call.args.includes('--effort'));
  assert.ok(call.args.includes('model_reasoning_effort="medium"'));
  assert.match(call.opts.input, /Check permissions/);
  assert.match(call.opts.input, /Preserve unresolved prior findings/);
  assert.match(call.opts.input, /Tests accompany feature/);
  assert.match(call.opts.input, /read-only shell commands/);
  assert.match(call.opts.input, /Do not publish, modify files, run tests/);
  assert.equal(call.opts.timeout, 30 * 60000);
  assert.equal(call.opts.idleTimeout, 5 * 60000);
  assert.equal(await readFile(path.join(s.dir, 'responses', id + '.jsonl'), 'utf8'), codexStream());
});

test('provider selection keeps independent model/effort and only switches waiting jobs', async (t) => {
  const { s, e } = await fixture(t);
  s.set('model', 'sonnet');
  s.set('effort', 'max');
  const waiting = s.enqueue('owner/repo#1');
  e.upsert('owner/repo', {
    number: 2,
    headRefOid: a,
    title: 'Second',
    url: 'https://github.com/owner/repo/pull/2',
    state: 'OPEN',
  });
  const running = s.enqueue('owner/repo#2');
  s.db.prepare("UPDATE jobs SET status='running' WHERE id=?").run(running);
  s.db
    .prepare(
      "UPDATE jobs SET retry_at=?,retry_count=2,error='Claude limit',failure_provider='claude' WHERE id=?",
    )
    .run(new Date(Date.now() + 600000).toISOString(), waiting);
  s.set('reviewProvider', 'codex');
  s.set('codexModel', 'test-codex-model');
  s.set('codexEffort', 'high');
  s.switchQueuedProvider();
  assert.equal(s.job(waiting).provider, 'codex');
  assert.equal(s.job(waiting).model, 'test-codex-model');
  assert.equal(s.job(waiting).effort, 'high');
  assert.equal(s.job(waiting).retry_at, null);
  assert.equal(s.job(waiting).retry_count, 2);
  assert.equal(s.job(waiting).provider_retry_count, 0);
  assert.equal(s.job(running).provider, 'claude');
  assert.equal(s.job(running).effort, 'max');
  const args = codexArgs(s.job(waiting), '/tmp/worktree');
  assert.equal(args[args.indexOf('--model') + 1], 'test-codex-model');
  assert.ok(args.includes('model_reasoning_effort="high"'));
  s.set('reviewProvider', 'claude');
  s.switchQueuedProvider();
  assert.equal(s.job(waiting).model, 'sonnet');
  assert.equal(s.job(waiting).effort, 'max');
});

test('Codex failure, limit, timeout and invalid review never publish and retain provider attribution', async (t) => {
  for (const [message, kind, expected] of [
    ['HTTP 429 usage limit reached', 'rate_limit', 'queued'],
    ['Not logged in. Run codex login', 'authentication', 'failed'],
    ['codex timed out after 30 minutes', 'review_timeout', 'failed'],
    ['codex produced no output for 5 minutes', 'stalled', 'failed'],
    ['', 'invalid_review', 'failed'],
  ])
    await t.test(kind, async (t) => {
      const { s } = await fixture(t);
      s.set('reviewProvider', 'codex');
      s.set('paused', false);
      s.set('publishPolicy', 'automatic');
      const id = s.enqueue('owner/repo#1');
      const f = fakeCommands({
        onCodex: () => {
          if (message) throw new Error(message);
        },
        codexOutput: codexStream('Invalid review'),
      });
      await drain(new Engine(s, { command: f.command }));
      assert.equal(s.job(id).status, expected);
      assert.equal(s.job(id).failure_kind, kind);
      assert.equal(s.job(id).failure_provider, 'codex');
      assert.ok(!f.calls.some((c) => c.args.includes('POST')));
      assert.equal(s.job(id).worktree, null);
    });
});

test('Codex cancellation cleans up and never publishes', async (t) => {
  const { s } = await fixture(t);
  s.set('reviewProvider', 'codex');
  s.set('paused', false);
  const id = s.enqueue('owner/repo#1');
  let started;
  const ready = new Promise((resolve) => {
    started = resolve;
  });
  const f = fakeCommands({
    onCodex: ({ signal }) =>
      new Promise((resolve, reject) => {
        started();
        signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true });
      }),
  });
  const e = new Engine(s, { command: f.command });
  await e.tick();
  await ready;
  e.cancel(id);
  await e.close();
  assert.equal(s.job(id).status, 'cancelled');
  assert.equal(s.job(id).worktree, null);
  assert.ok(!f.calls.some((c) => c.args.includes('POST')));
});

test('Codex automatic publishing uses the existing exact-commit review path', async (t) => {
  const { s } = await fixture(t);
  s.set('reviewProvider', 'codex');
  s.set('publishPolicy', 'automatic');
  const id = s.enqueue('owner/repo#1');
  const f = fakeCommands({ codexOutput: codexStream(result.replace('LGTM', 'BLOCKING')) });
  await new Engine(s, { command: f.command }).review(id, new AbortController().signal);
  assert.equal(s.job(id).status, 'published');
  const posts = f.calls.filter((c) => c.args.includes('POST'));
  assert.equal(posts.length, 1);
  assert.equal(JSON.parse(posts[0].opts.input).commit_id, a);
  assert.equal(JSON.parse(posts[0].opts.input).event, 'REQUEST_CHANGES');
});

test('provider settings survive restart and legacy jobs migrate as Claude', async (t) => {
  const { s } = await fixture(t);
  const id = s.enqueue('owner/repo#1');
  s.db.prepare('UPDATE jobs SET retry_count=2 WHERE id=?').run(id);
  s.db.exec(
    'ALTER TABLE jobs DROP COLUMN provider; ALTER TABLE jobs DROP COLUMN provider_retry_count;',
  );
  s.set('reviewProvider', 'codex');
  s.set('codexModel', 'example-model');
  const reopened = createStore(s.dir);
  try {
    assert.equal(reopened.get('reviewProvider'), 'codex');
    assert.equal(reopened.get('codexModel'), 'example-model');
    assert.equal(reopened.job(id).provider, 'claude');
    assert.equal(reopened.job(id).provider_retry_count, 2);
    reopened.switchQueuedProvider();
    assert.equal(reopened.job(id).provider, 'codex');
    assert.equal(reopened.job(id).retry_count, 2);
    assert.equal(reopened.job(id).provider_retry_count, 0);
  } finally {
    reopened.db.close();
  }
});

test('provider limit recovery rechecks the PR and uses Codex without changing review rules', async (t) => {
  const { s } = await fixture(t);
  s.set('paused', false);
  const id = s.enqueue('owner/repo#1', 'Preserve focus');
  const original = s.job(id).config;
  s.db
    .prepare(
      `UPDATE jobs SET status='failed',error='HTTP 429 usage limit reached',
    failure_provider='claude',failure_kind='rate_limit',retry_count=3,provider_retry_count=3,
    recovery_count=3,recovery_window=?,recovery_check_at=?,finished_at=? WHERE id=?`,
    )
    .run(
      new Date().toISOString(),
      new Date(Date.now() + 86400000).toISOString(),
      new Date(Date.now() - 3600000).toISOString(),
      id,
    );
  s.set('reviewProvider', 'codex');
  s.switchQueuedProvider({ resetRecovery: true });
  const f = fakeCommands();
  const e = new Engine(s, { command: f.command });
  await e.recoverFailed();
  assert.equal(s.job(id).status, 'queued');
  assert.equal(s.job(id).provider, 'codex');
  assert.equal(s.job(id).config, original);
  assert.equal(s.job(id).retry_count, 4);
  assert.equal(s.job(id).provider_retry_count, 0);
  await drain(e);
  assert.equal(s.job(id).status, 'awaiting_approval');
  assert.ok(f.calls.some((c) => c.cmd === 'codex'));
  assert.ok(!f.calls.some((c) => c.cmd === 'claude'));
});

test('Codex local checkout citations become portable file references before publication', () => {
  const text =
    result +
    '\nSee [src/a.js:2](/private/var/tmp/reviews/one/src/a.js:2) and [access check](file:///var/tmp/reviews/one/src/b.js:3).';
  const parsed = codexResult(codexStream(text), '/var/tmp/reviews/one').text;
  assert.match(parsed, /`src\/a.js:2`/);
  assert.match(parsed, /access check \(`src\/b.js:3`\)/);
  assert.doesNotMatch(parsed, /private|file:\/\/|\/var\/tmp/);
});

test('Codex process errors retain the final API failure instead of unrelated stderr warnings', async (t) => {
  const { dir } = await fixture(t);
  const executable = path.join(dir, 'codex');
  await writeFile(
    executable,
    `#!${process.execPath}\nconsole.error('Optional diagnostic warning');console.log(JSON.stringify({type:'turn.failed',error:{message:'HTTP 429 usage limit reached'}}));process.exitCode=1;`,
    { mode: 0o755 },
  );
  await assert.rejects(
    run('codex', [], { env: { PATH: dir + path.delimiter + process.env.PATH } }),
    /codex exited 1: HTTP 429 usage limit reached/,
  );
  const output = await run(process.execPath, ['-e', "console.error('Logged in using ChatGPT')"], {
    combineOutput: true,
  });
  assert.equal(output, 'Logged in using ChatGPT');
});

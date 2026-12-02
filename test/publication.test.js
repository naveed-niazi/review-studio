import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, copyFile, rm } from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

test('publication audit rejects credential and runtime artifacts without printing their contents', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'review-studio-publication-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', dir], { stdio: 'ignore' });
  await mkdir(path.join(dir, 'scripts'));
  await copyFile(
    new URL('../scripts/audit-release.mjs', import.meta.url),
    path.join(dir, 'scripts/audit-release.mjs'),
  );
  const audit = () =>
    spawnSync(process.execPath, ['scripts/audit-release.mjs'], { cwd: dir, encoding: 'utf8' });
  assert.equal(audit().status, 0);
  for (const [label, contents] of [
    ['OpenAI credential', ['sk', 'proj', 'x'.repeat(40)].join('-')],
    ['JWT credential', ['eyJ' + 'x'.repeat(20), 'y'.repeat(20), 'z'.repeat(20)].join('.')],
    ['personal absolute path', ['', 'Users', 'private-fixture', 'file'].join('/')],
  ]) {
    await writeFile(path.join(dir, 'README.md'), contents);
    const result = audit();
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(label));
    assert.ok(!result.stderr.includes(contents));
  }
  await writeFile(path.join(dir, 'README.md'), 'Fixture documentation');
  for (const filename of ['auth.json', 'studio.sqlite', 'sample.log']) {
    const target = path.join(dir, 'scripts', filename);
    await writeFile(target, 'private-fixture-value');
    const result = audit();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /runtime data, credential file, or generated artifact/);
    assert.ok(!result.stderr.includes('private-fixture-value'));
    await rm(target);
  }
  assert.equal(audit().status, 0);
});

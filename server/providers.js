import { normalizeReview } from './process.js';

export const providerName = (provider) => (provider === 'codex' ? 'Codex' : 'Claude');

export function codexArgs(job, worktree) {
  // Keep account credentials, but do not inherit interactive tools, hooks, project
  // instructions or approval rules from the user's normal coding sessions.
  return [
    'exec',
    '--json',
    '--ephemeral',
    '--color',
    'never',
    '--ignore-user-config',
    '--ignore-rules',
    '--sandbox',
    'read-only',
    '-c',
    'approval_policy="never"',
    '-c',
    'project_doc_max_bytes=0',
    '-c',
    `projects.${JSON.stringify(worktree)}.trust_level="untrusted"`,
    '-c',
    'web_search="disabled"',
    ...[
      'hooks',
      'plugins',
      'remote_plugin',
      'apps',
      'multi_agent',
      'multi_agent_v2',
      'browser_use',
      'computer_use',
      'image_generation',
      'memories',
      'shell_snapshot',
      'skill_mcp_dependency_install',
    ].flatMap((feature) => ['-c', `features.${feature}=false`]),
    ...(job.model === 'default' ? [] : ['--model', job.model]),
    '-c',
    `model_reasoning_effort=${JSON.stringify(job.effort)}`,
    '-',
  ];
}

export function codexResult(output, worktree) {
  const events = output
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        throw new Error('Codex returned an invalid event stream. See the review log.');
      }
    });
  const terminal = events.findLast((event) =>
    ['turn.completed', 'turn.failed'].includes(event.type),
  );
  if (!terminal || terminal.type !== 'turn.completed') {
    const failure = events.findLast(
      (event) => event.type === 'turn.failed' || event.type === 'error',
    );
    throw new Error(
      failure?.error?.message ||
        failure?.message ||
        'Codex exited without a completed review. See the review log.',
    );
  }
  const completedAt = events.indexOf(terminal);
  if (events.slice(completedAt + 1).some((event) => ['error', 'turn.started'].includes(event.type)))
    throw new Error('Codex exited without a completed review. See the review log.');
  const startedAt = events.findLastIndex(
    (event, index) => index < completedAt && event.type === 'turn.started',
  );
  const message = events
    .slice(startedAt + 1, completedAt)
    .findLast(
      (event) =>
        event.type === 'item.completed' &&
        event.item?.type === 'agent_message' &&
        (!event.item.phase || event.item.phase === 'final_answer'),
    );
  if (!message?.item.text?.trim()) throw new Error('Codex returned an empty review.');
  // Codex reports token usage, not a reliable dollar amount for subscription runs.
  let text = message.item.text;
  if (worktree) {
    // macOS resolves /var and /tmp through /private. Never publish links to the
    // temporary checkout, which disappears after review completion.
    const canonical = worktree.replace(/^\/private(?=\/(?:var|tmp)\/)/, '');
    const roots = [...new Set([worktree, canonical, `/private${canonical}`])].map(
      (root) => root + '/',
    );
    text = text.replace(/\[([^\]\n]*)\]\(([^)\n]+)\)/g, (link, label, target) => {
      let local = target.replace(/^file:\/\//, '');
      try {
        local = decodeURIComponent(local);
      } catch {}
      const root = roots.find((root) => local.startsWith(root));
      if (!root) return link;
      const relative = local.slice(root.length);
      return label === relative ? `\`${relative}\`` : `${label} (\`${relative}\`)`;
    });
    for (const root of roots) text = text.replaceAll(root, '');
  }
  return { text: normalizeReview(text, 'Codex'), cost: null };
}

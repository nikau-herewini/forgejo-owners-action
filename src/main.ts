import { readFile } from 'node:fs/promises';
import { at, detail, Diagnostic, systemCode } from './diagnostics.ts';
import { Forgejo } from './forgejo.ts';
import { positiveInt, record } from './policy.ts';

async function readEvent(path: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    const code = systemCode(error, ['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ENOTDIR', 'ELOOP', 'EIO']);
    throw new Diagnostic(`Cannot read the workflow event file${code ? ` (${code})` : ''}. Check the runner's event path and permissions.`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Diagnostic('The workflow event file is not valid JSON. Check the runner-provided event payload.');
  }
}

async function main() {
  const env = process.env;
  const mode = env.OWNERS_MODE ?? 'report';
  if (mode !== 'report' && mode !== 'enforce') throw new Diagnostic('Owner coverage mode must be report or enforce.');
  const eventPath = env.FORGEJO_EVENT_PATH || env.GITHUB_EVENT_PATH;
  const repo = env.FORGEJO_REPOSITORY || env.GITHUB_REPOSITORY;
  const server = env.FORGEJO_SERVER_URL || env.GITHUB_SERVER_URL;
  const api = env.FORGEJO_API_URL || env.GITHUB_API_URL || (server && `${server.replace(/\/$/, '')}/api/v1`);
  const eventName = env.FORGEJO_EVENT_NAME || env.GITHUB_EVENT_NAME;
  if (eventName !== 'pull_request_target') throw new Diagnostic('Run this action on pull_request_target. Check FORGEJO_EVENT_NAME or GITHUB_EVENT_NAME.');
  if (!eventPath || !repo || !api) {
    const missing = [
      !eventPath && 'FORGEJO_EVENT_PATH or GITHUB_EVENT_PATH',
      !repo && 'FORGEJO_REPOSITORY or GITHUB_REPOSITORY',
      !api && 'FORGEJO_API_URL or GITHUB_API_URL (or a server URL)',
    ].filter(Boolean);
    throw new Diagnostic(`Missing Forgejo Actions context: ${missing.join('; ')}.`);
  }
  const client = new Forgejo(api, repo, env.OWNERS_TOKEN ?? '');
  const payload = await readEvent(eventPath);
  const event = record(payload, 'workflow event');
  const pr = record(event.pull_request, 'workflow event pull_request');
  const number = pr.number;
  const target = record(pr.base, 'workflow event pull_request.base').ref;
  if (!positiveInt(number)) throw new Diagnostic('Expected a positive integer at workflow event pull_request.number.');
  if (typeof target !== 'string' || !target) throw new Diagnostic('Expected a non-empty target branch at workflow event pull_request.base.ref.');

  const result = await client.evaluate(number, target);
  console.log(`Owner coverage (${mode}) for PR #${result.number}, head ${result.head}, target ${JSON.stringify(result.target)} (base ${result.base}):`);
  if (!result.uncovered.length) {
    console.log(`All ${result.paths} paths are covered or CI-only.`);
  } else {
    console.log(`${result.uncovered.length} of ${result.paths} paths need owner approval:`);
    for (const { path, owners } of result.uncovered) console.log(`- ${JSON.stringify(path)}: ${owners.join(', ')}`);
    if (mode === 'enforce') {
      console.error('Owner coverage failed. Get the required approvals and rerun this job.');
      process.exitCode = 1;
    }
  }
}

main().catch((error: unknown) => {
  console.error(`Owner coverage could not be evaluated: ${detail(error)}`);
  process.exitCode = 1;
});

import { readFile } from 'node:fs/promises';
import { Forgejo } from './forgejo.ts';
import { positiveInt, record } from './policy.ts';

async function main() {
  const env = process.env;
  const mode = env.OWNERS_MODE ?? 'report';
  if (mode !== 'report' && mode !== 'enforce') throw new Error('Owner coverage mode must be report or enforce.');
  const eventPath = env.FORGEJO_EVENT_PATH || env.GITHUB_EVENT_PATH;
  const repo = env.FORGEJO_REPOSITORY || env.GITHUB_REPOSITORY;
  const server = env.FORGEJO_SERVER_URL || env.GITHUB_SERVER_URL;
  const api = env.FORGEJO_API_URL || env.GITHUB_API_URL || (server && `${server.replace(/\/$/, '')}/api/v1`);
  const eventName = env.FORGEJO_EVENT_NAME || env.GITHUB_EVENT_NAME;
  if (eventName !== 'pull_request_target') throw new Error('Run this action on pull_request_target.');
  if (!eventPath || !repo || !api) throw new Error('Missing Forgejo Actions context.');
  const event = record(JSON.parse(await readFile(eventPath, 'utf8')));
  const pr = record(event.pull_request);
  const number = pr.number;
  const target = record(pr.base).ref;
  if (!positiveInt(number) || typeof target !== 'string' || !target) throw new Error('Missing PR number or target branch.');

  const result = await new Forgejo(api, repo, env.OWNERS_TOKEN ?? '').evaluate(number, target);
  console.log(`Owner coverage (${mode}) for PR #${result.number}, head ${result.head}, target ${result.base}:`);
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
  console.error(`Owner coverage could not be evaluated: ${JSON.stringify(error instanceof Error ? error.message : 'Unknown error.')}`);
  process.exitCode = 1;
});

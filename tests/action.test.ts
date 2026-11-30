import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { parse } from 'yaml';

const run = promisify(execFile);
const base = 'b'.repeat(40);
const head = 'a'.repeat(40);
const sensitive = 'do-not-log-this-fixture-value';

async function fixture(
  mode: 'ok' | 'incomplete' | 'moving',
  options: {
    actionMode?: string;
    rootApproval?: 'active' | 'dismissed';
    event?: string | null;
    env?: Record<string, string | undefined>;
    failure?: { resource: string; status?: number; headers?: Record<string, string>; body?: string; disconnect?: boolean };
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'forgejo-owners-test-'));
  const event = join(dir, 'event.json');
  if (options.event !== null) {
    await writeFile(event, options.event ?? JSON.stringify({ pull_request: { number: 17, base: { ref: 'main' } } }));
  }
  let reads = 0;
  const requests: string[] = [];
  const server = createServer((request, res) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    requests.push(url.pathname + url.search);
    if (request.method !== 'GET' || request.headers.authorization !== 'token fixture-token') {
      res.writeHead(403).end(); return;
    }
    const path = url.pathname.replace('/forge/api/v1/repos/example/demo/', '');
    const failure = options.failure;
    if (failure && (path === failure.resource || path + url.search === failure.resource)) {
      if (failure.disconnect) request.socket.destroy();
      else res.writeHead(failure.status ?? 200, failure.headers ?? {}).end(failure.body ?? sensitive);
      return;
    }
    const list = (count: number, values: object[]) => res.writeHead(200, { 'X-Total-Count': count }).end(JSON.stringify(values));
    if (path === 'pulls/17') {
      const sha = mode === 'moving' && reads > 0 ? 'c'.repeat(40) : head;
      reads++;
      res.end(JSON.stringify({ number: 17, state: 'open', user: { id: 7, login: 'contributor' },
        head: { sha }, base: { sha: base, ref: 'main' } }));
    } else if (path === 'raw/.forgejo/owners.yml' && url.searchParams.get('ref') === base) {
      res.end('owners: [root-owner]\nrules: [{path: ops/**, review: owner, owners: [11]}]');
    } else if (path === 'pulls/17/files') {
      if (url.searchParams.get('page') === '1') list(2, [{ filename: 'ops/service.yml', status: 'changed' }]);
      else list(2, mode === 'incomplete' ? [] : [{ filename: 'docs/notes.md', status: 'added' }]);
    } else if (path === 'pulls/17/reviews' && url.searchParams.get('limit') === '1') {
      const count = options.rootApproval ? 3 : 2;
      const page = url.searchParams.get('page');
      if (page === '1') list(count, []); // Forgejo hid another user's draft review.
      else if (page === '2') list(count, [{ id: 20, state: 'APPROVED', user: { id: 11, login: 'operator' }, commit_id: head,
        updated_at: '2025-01-01T00:00:00Z', dismissed: false, stale: false }]);
      else list(count, [{ id: 21, state: 'APPROVED', user: { id: 12, login: 'root-owner' }, commit_id: head,
        updated_at: '2025-01-01T00:00:00Z', dismissed: options.rootApproval === 'dismissed', stale: false }]);
    } else res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try {
    const result = await run(process.execPath, ['dist/index.cjs'], {
      env: {
        FORGEJO_EVENT_NAME: 'pull_request_target', FORGEJO_EVENT_PATH: event, FORGEJO_REPOSITORY: 'example/demo',
        FORGEJO_API_URL: 'http://127.0.0.1:' + address.port + '/forge/api/v1', OWNERS_TOKEN: 'fixture-token',
        OWNERS_MODE: options.actionMode, ...options.env,
      },
      timeout: 5000,
    });
    return { ...result, requests };
  } catch (error) {
    throw Object.assign(error as Error, { requests });
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('bundled action reads the pinned base policy and reports coverage across all pages', async () => {
  const { stdout, stderr, requests } = await fixture('ok');
  assert.match(stdout, /1 of 2 paths need owner approval/);
  assert.ok(stdout.includes('"docs/notes.md": root-owner'));
  assert.ok(!stdout.includes('ops/service') && !stdout.includes('fixture-token'));
  assert.equal(stderr, '');
  assert.ok(requests.some(path => path.endsWith('files?page=2&limit=50')));
  assert.ok(requests.some(path => path.endsWith('reviews?page=2&limit=1')));
});

test('enforce fails for missing or dismissed approval and passes after active approval', async () => {
  for (const rootApproval of [undefined, 'dismissed'] as const) {
    await assert.rejects(fixture('ok', { actionMode: 'enforce', rootApproval }),
      { code: 1, stdout: /needs? owner approval/, stderr: /Owner coverage failed/ });
  }
  const { stdout, stderr } = await fixture('ok', { actionMode: 'enforce', rootApproval: 'active' });
  assert.match(stdout, /All 2 paths are covered or CI-only/);
  assert.equal(stderr, '');
});

test('an unknown enforcement mode does not silently become report-only', async () => {
  await assert.rejects(fixture('ok', { actionMode: 'enfore' }),
    { code: 1, stderr: /Owner coverage mode must be report or enforce/ });
});

test('bundled action reports no coverage result for incomplete or changing data', async () => {
  for (const actionMode of ['report', 'enforce']) {
    await assert.rejects(fixture('incomplete', { actionMode }), {
      code: 1, stdout: '', stderr: /pulls\/17\/files page 2: Incomplete or inconsistent pagination\. Received an empty page after 1 of 2 files/,
    });
  }
  await assert.rejects(fixture('moving'), { code: 1, stdout: '', stderr: /PR changed while evaluating owner coverage for #17: head SHA/ });
});

async function diagnostic(options: Parameters<typeof fixture>[1], message: RegExp) {
  await assert.rejects(fixture('ok', options), (error: unknown) => {
    const result = error as { code: number; stdout: string; stderr: string; requests: string[] };
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stderr, /do-not-log-this-fixture-value|fixture-token|forgejo-owners-test-/);
    assert.equal(result.stderr.trimEnd().split('\n').length, 1);
    assert.ok(!result.requests.some(path => path.includes('/redirect-target')));
    return true;
  });
}

test('the composite step explains a missing or unsupported Node runtime', async () => {
  const action = parse(await readFile('action.yml', 'utf8')) as { runs: { steps: { run: string }[] } };
  const dir = await mkdtemp(join(tmpdir(), 'forgejo-owners-runtime-'));
  try {
    const step = () => run('/bin/bash', ['-e', '-c', action.runs.steps[0].run], { env: { PATH: dir } });
    const expected = { code: 1, stdout: '', stderr: /Install Node\.js 22 or later/ };
    await assert.rejects(step(), expected);
    await writeFile(join(dir, 'node'), '#!/bin/bash\nexit 1\n', { mode: 0o755 });
    await assert.rejects(step(), expected);
    await writeFile(join(dir, 'node'), '#!/bin/bash\nexit 0\n');
    assert.equal((await step()).stderr, '');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('configuration and event errors identify the input without logging its value', async () => {
  await diagnostic({ env: { FORGEJO_REPOSITORY: undefined, FORGEJO_EVENT_PATH: undefined } },
    /Missing Forgejo Actions context: FORGEJO_EVENT_PATH .*; FORGEJO_REPOSITORY/);
  await diagnostic({ env: { FORGEJO_API_URL: sensitive } }, /Expected a Forgejo API URL ending in \/api\/v1/);
  await diagnostic({ env: { OWNERS_TOKEN: `${sensitive}\n` } }, /token input contains whitespace/);
  await diagnostic({ event: null }, /Cannot read the workflow event file \(ENOENT\)/);
  await diagnostic({ event: sensitive }, /workflow event file is not valid JSON/);
  await diagnostic({ event: '{"pull_request":{"number":0,"base":{"ref":"main"}}}' }, /workflow event pull_request\.number/);
});

test('HTTP failures give a status and next step, never the response body or redirect target', async () => {
  for (const [status, message] of [
    [302, /HTTP 302\. Redirects are not followed/],
    [401, /HTTP 401\. Check the token/],
    [403, /HTTP 403\. Check the token/],
    [429, /HTTP 429\. Forgejo rate-limited/],
    [503, /HTTP 503\. Check Forgejo or its proxy/],
  ] as const) {
    await diagnostic({ failure: { resource: 'pulls/17', status, headers: { Location: `/redirect-target/${sensitive}` } } }, message);
  }
  await diagnostic({ failure: { resource: 'raw/.forgejo/owners.yml', status: 404 } },
    /PR #17 base policy \.forgejo\/owners\.yml at b{40}: Forgejo returned HTTP 404.*pinned base revision/);
});

test('invalid responses name the endpoint, page, field, or YAML location', async () => {
  await diagnostic({ failure: { resource: 'pulls/17' } }, /pulls\/17 \(initial PR snapshot\): Expected JSON/);
  await diagnostic({ failure: { resource: 'pulls/17', body: '{"number":17,"state":"open"}' } },
    /pulls\/17 \(initial PR snapshot\): Expected an object at PR base/);
  await diagnostic({ failure: { resource: 'pulls/17/files?page=2&limit=50', body: '[]' } },
    /pulls\/17\/files page 2: .*Missing or invalid X-Total-Count/);
  await diagnostic({ failure: { resource: 'pulls/17/files?page=2&limit=50', headers: { 'X-Total-Count': '3' }, body: '[]' } },
    /pulls\/17\/files page 2: .*X-Total-Count changed from 2 to 3/);
  await diagnostic({ failure: { resource: 'pulls/17/reviews', headers: { 'X-Total-Count': '1' },
    body: JSON.stringify([{ id: 20, state: 'APPROVED', user: { id: 11, login: 'owner' }, updated_at: sensitive }]) } },
    /pulls\/17\/reviews: Incomplete voting review ID 20.*updated_at, commit_id, dismissed, stale/);
  await diagnostic({ failure: { resource: 'raw/.forgejo/owners.yml', body: `owners: [${sensitive}]\nowners: [other]` } },
    /base policy.*Invalid YAML.*DUPLICATE_KEY.*line 2, column 1/);
});

test('transport and body-read failures retain the request stage', async () => {
  await diagnostic({ failure: { resource: 'pulls/17', disconnect: true } },
    /pulls\/17 \(initial PR snapshot\): Forgejo request failed/);
  await diagnostic({ failure: { resource: 'pulls/17/files', headers: { 'Content-Encoding': 'gzip' } } },
    /pulls\/17\/files page 1: Reading the Forgejo response body failed/);
});

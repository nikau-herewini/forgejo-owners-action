import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const base = 'b'.repeat(40);
const head = 'a'.repeat(40);

async function fixture(
  mode: 'ok' | 'incomplete' | 'moving',
  options: { actionMode?: string; rootApproval?: 'active' | 'dismissed' } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'forgejo-owners-test-'));
  const event = join(dir, 'event.json');
  await writeFile(event, JSON.stringify({ pull_request: { number: 17, base: { ref: 'main' } } }));
  let reads = 0;
  const requests: string[] = [];
  const server = createServer((request, res) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    requests.push(url.pathname + url.search);
    if (request.method !== 'GET' || request.headers.authorization !== 'token fixture-token') {
      res.writeHead(403).end(); return;
    }
    const path = url.pathname.replace('/forge/api/v1/repos/example/demo/', '');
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
        OWNERS_MODE: options.actionMode,
      },
      timeout: 5000,
    });
    return { ...result, requests };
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
  await assert.rejects(fixture('incomplete'), /Incomplete or inconsistent pagination/);
  await assert.rejects(fixture('incomplete', { actionMode: 'enforce' }), /Incomplete or inconsistent pagination/);
  await assert.rejects(fixture('moving'), /PR changed while evaluating/);
});

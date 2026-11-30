import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePolicy, uncoveredPaths } from '../src/policy.ts';
import { changedPaths, supporters } from '../src/forgejo.ts';

const policy = parsePolicy(`owners: [root-user]
default: owner
rules:
  - path: 'docs/**'
    review: ci-only
  - path: 'docs/ops.md'
    review: owner
    owners: [42]
  - path: '.forgejo/**'
    review: ci-only
  - path: 'tools/*.md'
    review: ci-only
`);
const root = { id: 1, login: 'root-user' };
const ops = { id: 42, login: 'operator' };
const contributor = { id: 3, login: 'contributor' };
const head = 'a'.repeat(40);
const vote = (overrides: object = {}) => ({
  id: 1, state: 'APPROVED', user: ops, commit_id: head, dismissed: false, stale: false,
  updated_at: '2025-01-01T10:00:00Z', ...overrides,
});

test('last rule wins, owners cover different paths, and wildcards respect directory boundaries', () => {
  const paths = ['docs/.detail.md', 'docs/ops.md', 'docs/nested/guide.md', 'src/main.ts', 'tools/readme.md', 'tools/nested/readme.md'];
  assert.deepEqual(uncoveredPaths(policy, paths, [root]), [{ path: 'docs/ops.md', owners: [42] }]);
  assert.deepEqual(uncoveredPaths(policy, paths, [ops]).map(entry => entry.path), ['src/main.ts', 'tools/nested/readme.md']);
  assert.deepEqual(uncoveredPaths(policy, paths, [root, ops]), []);
});

test('the policy always requires a top-level owner, even under a CI-only glob', () => {
  assert.deepEqual(uncoveredPaths(policy, ['.forgejo/owners.yml', '.forgejo/ci.yml'], [ops]),
    [{ path: '.forgejo/owners.yml', owners: ['root-user'] }]);
});

test('additions, deletions, case-sensitive paths, and both sides of a rename', () => {
  const paths = changedPaths([
    { filename: 'docs/new.md', previous_filename: 'src/private.md', status: 'renamed' },
    { filename: 'Docs/notes.md', status: 'added' },
    { filename: 'src/deleted.md', status: 'deleted' },
  ]);
  assert.deepEqual(uncoveredPaths(policy, paths, [contributor]).map(entry => entry.path),
    ['src/private.md', 'Docs/notes.md', 'src/deleted.md']);
  assert.throws(() => changedPaths([{ filename: 'docs/new.md', status: 'renamed' }]), /original path/);
});

test('only a current, active, non-superseded vote adds a supporter', () => {
  assert.deepEqual(supporters(contributor, head, [vote(), { id: 3, state: 'COMMENT' }]), [contributor, ops]);
  for (const rejected of [vote({ dismissed: true }), vote({ stale: true }), vote({ commit_id: 'b'.repeat(40) })]) {
    assert.deepEqual(supporters(contributor, head, [rejected]), [contributor]);
  }
  assert.deepEqual(supporters(contributor, head, [vote({ id: 5 }), vote({ id: 4, state: 'REQUEST_CHANGES',
    submitted_at: '2025-01-01T09:00:00Z', updated_at: '2025-01-01T11:00:00Z' })]), [contributor]);
});

test('dismissal timestamps do not mask an active vote; conflicting active votes fail closed', () => {
  const active = vote({ id: 3 });
  const dismissed = vote({ id: 2, dismissed: true, commit_id: 'b'.repeat(40) });
  const objection = vote({ id: 4, state: 'REQUEST_CHANGES' });
  for (const votes of [[dismissed, active], [active, dismissed]]) {
    assert.deepEqual(supporters(contributor, head, votes), [contributor, ops]);
    assert.deepEqual(supporters(contributor, head, [objection, ...votes]), [contributor]);
    assert.deepEqual(supporters(contributor, head, [...votes, objection]), [contributor]);
  }
});

test('glob punctuation never broadens an exemption into regex alternation', () => {
  const literal = parsePolicy('owners: [root-user]\nrules: [{path: "docs/(a|b).md", review: ci-only}]');
  assert.deepEqual(uncoveredPaths(literal, ['docs/(a|b).md', 'docs/a.md', 'docs/b.md'], [contributor])
    .map(entry => entry.path), ['docs/a.md', 'docs/b.md']);
});

test('invalid or ambiguous policy data is rejected', () => {
  for (const input of ['owners: []', 'owners: [a]\nunknown: true', 'owners: [a]\nowners: [b]',
    'owners: [a]\ndefault: ci-only', 'owners: [a]\nrules: [{path: ../secret, review: ci-only}]',
    'owners: [a]\nrules: [{path: docs/**, review: ci-only, owners: [b]}]', 'owners: &a [alice, *a]']) {
    assert.throws(() => parsePolicy(input));
  }
});

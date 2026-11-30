import { account, parsePolicy, POLICY_PATH, positiveInt, record, repoPath, uncoveredPaths } from './policy.ts';
import type { Account } from './policy.ts';

type Pull = { author: Account; head: string; base: string; baseRef: string };
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function sha(value: unknown): value is string {
  return typeof value === 'string' && SHA.test(value);
}

function pull(value: unknown, number: number): Pull {
  const row = record(value);
  const base = record(row.base);
  const head = record(row.head);
  if (row.number !== number || row.state !== 'open' || !sha(base.sha) || !sha(head.sha) ||
    typeof base.ref !== 'string' || !base.ref) throw new Error('Expected an open PR with a base and head revision.');
  return { author: account(row.user), head: head.sha, base: base.sha, baseRef: base.ref };
}

export function changedPaths(rows: unknown[]): string[] {
  const seen = new Set<string>();
  const paths = new Set<string>();
  for (const value of rows) {
    const { filename, status, previous_filename: previous } = record(value);
    if (!repoPath(filename) || seen.has(filename)) throw new Error('Missing or duplicate changed file.');
    seen.add(filename);
    if (status !== 'renamed' && status !== 'added' && status !== 'deleted' && status !== 'changed' &&
      status !== 'unchanged' && status !== 'copied') throw new Error('Unknown changed-file status.');
    paths.add(filename);
    if (status === 'renamed') {
      if (!repoPath(previous) || previous === filename) throw new Error('Missing original path for a rename.');
      paths.add(previous);
    }
  }
  return [...paths];
}

export function supporters(author: Account, head: string, rows: unknown[]): Account[] {
  const latest = new Map<number, { time: number; approved: boolean; reviewer: Account }>();
  const seen = new Set<number>();
  for (const value of rows) {
    const row = record(value);
    if (!positiveInt(row.id) || seen.has(row.id)) throw new Error('Missing or duplicate review ID.');
    const id = row.id;
    seen.add(id);
    if (row.state === 'COMMENT' || row.state === 'PENDING' || row.state === 'REQUEST_REVIEW') continue;
    if (row.state !== 'APPROVED' && row.state !== 'REQUEST_CHANGES' && row.state !== '') {
      throw new Error('Unknown review state.');
    }
    // Forgejo can return an empty state for a non-voting review.
    if (row.state === '') continue;
    const reviewer = account(row.user);
    // The API's submitted_at is the row creation time, including time spent as a draft.
    const time = typeof row.updated_at === 'string' ? Date.parse(row.updated_at) : NaN;
    if (!Number.isFinite(time) || !sha(row.commit_id) || typeof row.dismissed !== 'boolean' ||
      typeof row.stale !== 'boolean') throw new Error('Incomplete voting review.');
    const prior = latest.get(reviewer.id);
    const approved = row.state === 'APPROVED' && row.commit_id === head && !row.dismissed && !row.stale;
    if (!prior || time > prior.time || (time === prior.time && !approved && prior.approved)) {
      latest.set(reviewer.id, { time, reviewer, approved });
    }
  }
  return [author, ...[...latest.values()].filter(review => review.approved).map(review => review.reviewer)];
}

export class Forgejo {
  private api: URL;
  private prefix: string;
  private token: string;

  constructor(api: string, repository: string, token: string) {
    this.api = new URL(api.endsWith('/') ? api : `${api}/`);
    if (!['https:', 'http:'].includes(this.api.protocol) || this.api.username || this.api.password ||
      this.api.search || this.api.hash || !this.api.pathname.endsWith('/api/v1/')) {
      throw new Error('Expected a Forgejo API URL ending in /api/v1.');
    }
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !repoPath(repository)) throw new Error('Invalid repository name.');
    this.prefix = `repos/${repository.split('/').map(encodeURIComponent).join('/')}`;
    if (!token) throw new Error('A read-only Forgejo token is required.');
    this.token = token;
  }

  private async get(resource: string, query: Record<string, string> = {}): Promise<Response> {
    const url = new URL(`${this.prefix}/${resource}`, this.api);
    url.search = new URLSearchParams(query).toString();
    const response = await fetch(url, {
      headers: { Authorization: `token ${this.token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Forgejo ${resource} returned HTTP ${response.status}.`);
    return response;
  }

  private async list(resource: string): Promise<unknown[]> {
    const rows: unknown[] = [];
    let total: number | undefined;
    for (let page = 1; page <= 1000; page++) {
      const response = await this.get(resource, { page: String(page), limit: '50' });
      const raw = response.headers.get('X-Total-Count');
      const count = raw !== null && /^\d+$/.test(raw) ? Number(raw) : NaN;
      const items: unknown = await response.json();
      if (!Array.isArray(items) || !Number.isSafeInteger(count) || (total !== undefined && total !== count) ||
        rows.length + items.length > count || (!items.length && rows.length < count)) {
        throw new Error(`Incomplete or inconsistent pagination for ${resource}.`);
      }
      total = count;
      rows.push(...items);
      if (rows.length === total) return rows;
    }
    throw new Error(`Pagination limit reached for ${resource}.`);
  }

  private async reviews(resource: string): Promise<unknown[]> {
    // Forgejo counts other users' draft reviews before filtering them out of each page.
    // A one-row page distinguishes a hidden review from a server-side page-size cap.
    const rows: unknown[] = [];
    let total: number | undefined;
    for (let page = 1; page <= 1000; page++) {
      const response = await this.get(resource, { page: String(page), limit: '1' });
      const raw = response.headers.get('X-Total-Count');
      const count = raw !== null && /^\d+$/.test(raw) ? Number(raw) : NaN;
      const items: unknown = await response.json();
      if (!Array.isArray(items) || items.length > 1 || !Number.isSafeInteger(count) ||
        (total !== undefined && total !== count) || (count < page && items.length)) {
        throw new Error(`Incomplete or inconsistent pagination for ${resource}.`);
      }
      total = count;
      rows.push(...items);
      if (page >= count) return rows;
    }
    throw new Error(`Pagination limit reached for ${resource}.`);
  }

  async evaluate(number: number, target: string) {
    if (!positiveInt(number)) throw new Error('Invalid PR number.');
    const resource = `pulls/${number}`;
    const before = pull(await (await this.get(resource)).json(), number);
    if (before.baseRef !== target) throw new Error('PR target no longer matches the workflow event.');
    const [policy, files, reviews] = await Promise.all([
      this.get(`raw/${POLICY_PATH}`, { ref: before.base }).then(response => response.text()).then(parsePolicy),
      this.list(`${resource}/files`).then(changedPaths),
      this.reviews(`${resource}/reviews`).then(rows => supporters(before.author, before.head, rows)),
    ]);
    const after = pull(await (await this.get(resource)).json(), number);
    if (after.head !== before.head || after.base !== before.base || after.baseRef !== before.baseRef ||
      after.author.id !== before.author.id || after.author.login !== before.author.login) {
      throw new Error('PR changed while evaluating owner coverage. Run the check again.');
    }
    return { number, head: before.head, base: before.base, paths: files.length, uncovered: uncoveredPaths(policy, files, reviews) };
  }
}

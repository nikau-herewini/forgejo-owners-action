import { at, Diagnostic, systemCode } from './diagnostics.ts';
import { account, parsePolicy, POLICY_PATH, positiveInt, record, repoPath, uncoveredPaths } from './policy.ts';
import type { Account } from './policy.ts';

type Pull = { author: Account; head: string; base: string; baseRef: string };
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const REQUEST_TIMEOUT = 30_000;
const MAX_PAGES = 1000;

function sha(value: unknown): value is string {
  return typeof value === 'string' && SHA.test(value);
}

function pull(value: unknown, number: number): Pull {
  const row = record(value, 'PR response');
  if (row.number !== number) throw new Diagnostic('PR response number does not match the requested PR.');
  if (row.state !== 'open') throw new Diagnostic('Expected an open PR. Check whether the PR was closed or merged.');
  const base = record(row.base, 'PR base');
  const head = record(row.head, 'PR head');
  if (!sha(base.sha)) throw new Diagnostic('Expected a commit SHA at PR base.sha.');
  if (!sha(head.sha)) throw new Diagnostic('Expected a commit SHA at PR head.sha.');
  if (typeof base.ref !== 'string' || !base.ref) throw new Diagnostic('Expected a target branch at PR base.ref.');
  return { author: account(row.user, 'PR user'), head: head.sha, base: base.sha, baseRef: base.ref };
}

export function changedPaths(rows: unknown[]): string[] {
  const seen = new Set<string>();
  const paths = new Set<string>();
  for (const [index, value] of rows.entries()) {
    const where = `changed file #${index + 1}`;
    const { filename, status, previous_filename: previous } = record(value, where);
    if (!repoPath(filename)) throw new Diagnostic(`Missing or invalid filename in ${where}.`);
    if (seen.has(filename)) throw new Diagnostic(`Duplicate filename in ${where}.`);
    seen.add(filename);
    if (status !== 'renamed' && status !== 'added' && status !== 'deleted' && status !== 'changed' &&
      status !== 'unchanged' && status !== 'copied') throw new Diagnostic(`Unknown changed-file status in ${where}.`);
    paths.add(filename);
    if (status === 'renamed') {
      if (!repoPath(previous) || previous === filename) throw new Diagnostic(`Expected a distinct original path (previous_filename) for rename in ${where}.`);
      paths.add(previous);
    }
  }
  return [...paths];
}

export function supporters(author: Account, head: string, rows: unknown[]): Account[] {
  const latest = new Map<number, { time: number; approved: boolean; reviewer: Account }>();
  const seen = new Set<number>();
  for (const [index, value] of rows.entries()) {
    const where = `review row #${index + 1}`;
    const row = record(value, where);
    if (!positiveInt(row.id)) throw new Diagnostic(`Missing or invalid review ID in ${where}.`);
    if (seen.has(row.id)) throw new Diagnostic(`Duplicate review ID ${row.id} in ${where}.`);
    const id = row.id;
    seen.add(id);
    if (row.state === 'COMMENT' || row.state === 'PENDING' || row.state === 'REQUEST_REVIEW') continue;
    if (row.state !== 'APPROVED' && row.state !== 'REQUEST_CHANGES' && row.state !== '') {
      throw new Diagnostic(`Unknown review state for review ID ${id}.`);
    }
    // Forgejo can return an empty state for a non-voting review.
    if (row.state === '') continue;
    const reviewer = account(row.user, `review ID ${id} user`);
    // The API's submitted_at is the row creation time, including time spent as a draft.
    const time = typeof row.updated_at === 'string' ? Date.parse(row.updated_at) : NaN;
    const invalid = [
      !Number.isFinite(time) && 'updated_at',
      !sha(row.commit_id) && 'commit_id',
      typeof row.dismissed !== 'boolean' && 'dismissed',
      typeof row.stale !== 'boolean' && 'stale',
    ].filter(Boolean);
    if (invalid.length) throw new Diagnostic(`Incomplete voting review ID ${id}. Missing or invalid fields: ${invalid.join(', ')}.`);
    // A dismissal updates updated_at but is not a new vote by the reviewer.
    if (row.dismissed) continue;
    const prior = latest.get(reviewer.id);
    const approved = row.state === 'APPROVED' && row.commit_id === head && !row.stale;
    if (!prior || time > prior.time || (time === prior.time && !approved && prior.approved)) {
      latest.set(reviewer.id, { time, reviewer, approved });
    }
  }
  return [author, ...[...latest.values()].filter(review => review.approved).map(review => review.reviewer)];
}

function transportError(stage: string, phase: string, signal: AbortSignal, error: unknown): Diagnostic {
  if (signal.aborted) return new Diagnostic(`${stage}: ${phase} timed out after ${REQUEST_TIMEOUT / 1000} seconds. Check Forgejo availability and rerun.`);
  const cause = error instanceof Error ? error.cause : undefined;
  const code = systemCode(cause, ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH',
    'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'ERR_INVALID_CHAR', 'CERT_HAS_EXPIRED',
    'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'ERR_TLS_CERT_ALTNAME_INVALID']);
  return new Diagnostic(`${stage}: ${phase} failed${code ? ` (${code})` : ''}. Check the API URL and runner connectivity.`);
}

function httpHint(status: number, policy: boolean): string {
  if (status >= 300 && status < 400) return 'Redirects are not followed. Use the canonical Forgejo API URL.';
  if (status === 401 || status === 403) return 'Check the token is valid and has repository and pull request read access.';
  if (status === 404 && policy) return `Ensure ${POLICY_PATH} exists at the pinned base revision and the token can read it.`;
  if (status === 404) return 'Check the API URL, repository and PR exist, and the token can read them.';
  if (status === 429) return 'Forgejo rate-limited the request. Wait and rerun.';
  if (status >= 500) return 'Check Forgejo or its proxy for service errors, then rerun.';
  return 'Check Forgejo or proxy logs for the failed request.';
}

function parseJSON(body: string, stage: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw new Diagnostic(`${stage}: Expected JSON from Forgejo. Check whether a proxy or login page intercepted the request.`);
  }
}

export class Forgejo {
  private api: URL;
  private prefix: string;
  private token: string;

  constructor(api: string, repository: string, token: string) {
    const parsed = URL.parse(api);
    if (!parsed || !['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password ||
      /[?#]/.test(parsed.href) || !/\/api\/v1\/?$/.test(parsed.pathname)) {
      throw new Diagnostic('Expected a Forgejo API URL ending in /api/v1 without credentials, query, or fragment. Check the runner API URL.');
    }
    if (!parsed.pathname.endsWith('/')) parsed.pathname += '/';
    this.api = parsed;
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !repoPath(repository)) {
      throw new Diagnostic('Expected an owner/repository name. Check FORGEJO_REPOSITORY or GITHUB_REPOSITORY.');
    }
    this.prefix = `repos/${repository.split('/').map(encodeURIComponent).join('/')}`;
    if (!token.trim()) throw new Diagnostic('A read-only Forgejo token is required. Set the token input from a repository secret.');
    if (/[^\x21-\x7e]/.test(token)) throw new Diagnostic('The token input contains whitespace or invalid characters. Check the configured secret.');
    this.token = token;
  }

  private async get(resource: string, stage: string, query: Record<string, string> = {}) {
    const url = new URL(`${this.prefix}/${resource}`, this.api);
    url.search = new URLSearchParams(query).toString();
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT);
    let response: Response;
    try {
      // Inspect the status for diagnostics, but never send the token to a redirect target.
      response = await fetch(url, { headers: { Authorization: `token ${this.token}` }, redirect: 'manual', signal });
    } catch (error) {
      throw transportError(stage, 'Forgejo request', signal, error);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Diagnostic(`${stage}: Forgejo returned HTTP ${response.status}. ${httpHint(response.status, resource === `raw/${POLICY_PATH}`)}`);
    }
    try {
      return { body: await response.text(), headers: response.headers };
    } catch (error) {
      throw transportError(stage, 'Reading the Forgejo response body', signal, error);
    }
  }

  private async list(resource: string, reviews = false): Promise<unknown[]> {
    // Forgejo counts hidden draft reviews. A one-row review page distinguishes
    // a hidden review from a server-side page-size cap.
    const rows: unknown[] = [];
    let total: number | undefined;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const stage = `${resource} page ${page}`;
      const { body, headers } = await this.get(resource, stage, { page: String(page), limit: reviews ? '1' : '50' });
      const raw = headers.get('X-Total-Count');
      const count = raw !== null && /^\d+$/.test(raw) ? Number(raw) : NaN;
      const items = parseJSON(body, stage);
      const invalid = (reason: string) => new Diagnostic(`${stage}: Incomplete or inconsistent pagination. ${reason}`);
      if (!Array.isArray(items)) throw invalid('Expected a JSON array.');
      if (!Number.isSafeInteger(count)) throw invalid('Missing or invalid X-Total-Count header.');
      if (total !== undefined && total !== count) throw invalid(`X-Total-Count changed from ${total} to ${count}. Rerun the check.`);
      if (reviews && items.length > 1) throw invalid(`Expected at most 1 review, got ${items.length}.`);
      if (reviews && count < page && items.length) throw invalid(`Received a review beyond the reported total of ${count}.`);
      if (!reviews && rows.length + items.length > count) throw invalid(`Received more files than the reported total of ${count}.`);
      if (!reviews && !items.length && rows.length < count) throw invalid(`Received an empty page after ${rows.length} of ${count} files.`);
      total = count;
      rows.push(...items);
      if (reviews ? page >= total : rows.length === total) return rows;
    }
    throw new Diagnostic(`${resource}: Pagination limit reached (${MAX_PAGES} pages, ${rows.length} visible records read, ${total} reported).`);
  }

  private async snapshot(resource: string, number: number, phase: string) {
    const stage = `${resource} (${phase} PR snapshot)`;
    const { body } = await this.get(resource, stage);
    const data = parseJSON(body, stage);
    return at(stage, () => pull(data, number));
  }

  async evaluate(number: number, target: string) {
    if (!positiveInt(number)) throw new Diagnostic('Invalid PR number.');
    const resource = `pulls/${number}`;
    const before = await this.snapshot(resource, number, 'initial');
    if (before.baseRef !== target) throw new Diagnostic(`PR #${number} target no longer matches the workflow event. Run the check from a fresh PR event.`);
    const policyStage = `PR #${number} base policy ${POLICY_PATH} at ${before.base}`;
    const [policy, files, reviews] = await Promise.all([
      this.get(`raw/${POLICY_PATH}`, policyStage, { ref: before.base }).then(({ body }) => at(policyStage, () => parsePolicy(body))),
      this.list(`${resource}/files`).then(rows => at(`${resource}/files`, () => changedPaths(rows))),
      this.list(`${resource}/reviews`, true).then(rows => at(`${resource}/reviews`, () => supporters(before.author, before.head, rows))),
    ]);
    const after = await this.snapshot(resource, number, 'final');
    const changed = [
      after.head !== before.head && 'head SHA',
      after.base !== before.base && 'base SHA',
      after.baseRef !== before.baseRef && 'target branch',
      (after.author.id !== before.author.id || after.author.login !== before.author.login) && 'author',
    ].filter(Boolean);
    if (changed.length) throw new Diagnostic(`PR changed while evaluating owner coverage for #${number}: ${changed.join(', ')}. Run the check again.`);
    return { number, head: before.head, base: before.base, target: before.baseRef, paths: files.length,
      uncovered: at(`PR #${number} path coverage`, () => uncoveredPaths(policy, files, reviews)) };
  }
}

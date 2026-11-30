import picomatch from 'picomatch';
import { parseDocument } from 'yaml';
import { Diagnostic } from './diagnostics.ts';

export const POLICY_PATH = '.forgejo/owners.yml';
export type Owner = string | number;
export type ReviewMode = 'owner' | 'ci-only';
export type Account = { id: number; login: string };
export type Rule = { matches: (path: string) => boolean; review: ReviewMode; owners?: Owner[] };
export type Policy = { owners: Owner[]; rules: Rule[] };
export type Uncovered = { path: string; owners: Owner[] };

export function record(value: unknown, where: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Diagnostic(`Expected an object at ${where}.`);
  return value as Record<string, unknown>;
}

export function positiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function login(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]+$/.test(value);
}

export function account(value: unknown, where: string): Account {
  const item = record(value, where);
  if (!positiveInt(item.id)) throw new Diagnostic(`Expected a positive account ID at ${where}.id.`);
  if (!login(item.login)) throw new Diagnostic(`Expected a Forgejo username at ${where}.login.`);
  return { id: item.id, login: item.login.toLowerCase() };
}

export function repoPath(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0') &&
    value.split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

function keys(value: Record<string, unknown>, allowed: string[], where: string) {
  if (Object.keys(value).some(key => !allowed.includes(key))) {
    throw new Diagnostic(`Unknown key in ${where}. Allowed keys: ${allowed.join(', ')}.`);
  }
}

function owners(value: unknown, where: string): Owner[] {
  if (!Array.isArray(value) || !value.length) throw new Diagnostic(`Expected a non-empty owner list in ${where}.`);
  return value.map((owner: unknown, index) => {
    if (positiveInt(owner)) return owner;
    if (login(owner)) return owner.toLowerCase();
    throw new Diagnostic(`Invalid owner #${index + 1} in ${where}. Use a username or a positive account ID.`);
  });
}

export function parsePolicy(text: string): Policy {
  if (Buffer.byteLength(text) > 64 * 1024) throw new Diagnostic('Owner policy exceeds 64 KiB.');
  const document = parseDocument(text, { uniqueKeys: true });
  const problem = document.errors[0] ?? document.warnings[0];
  if (problem) {
    const position = problem.linePos?.[0];
    const location = position ? ` at line ${position.line}, column ${position.col}` : '';
    throw new Diagnostic(`Invalid YAML in owner policy (${problem.code})${location}.`);
  }
  let parsed: unknown;
  try {
    parsed = document.toJS({ maxAliasCount: 0 });
  } catch {
    throw new Diagnostic('Cannot read owner policy YAML values. Use plain values without aliases.');
  }
  const root = record(parsed, 'owner policy');
  keys(root, ['owners', 'default', 'rules'], 'owner policy');
  if (root.default !== undefined && root.default !== 'owner') throw new Diagnostic('Only default: owner is supported.');
  const entries = root.rules === undefined ? [] : root.rules;
  if (!Array.isArray(entries)) throw new Diagnostic('Expected a list at owner policy rules.');
  const rules = entries.map((entry: unknown, index): Rule => {
    const where = `rule ${index + 1}`;
    const rule = record(entry, where);
    keys(rule, ['path', 'review', 'owners'], where);
    if (!repoPath(rule.path) || /[\\[\]{}\u0000-\u001f]/u.test(rule.path) ||
      rule.path.split('/').some(part => part !== '**' && part.includes('**'))) {
      throw new Diagnostic(`Invalid path glob in ${where}. Use a relative path with *, ?, or full ** segments.`);
    }
    if (rule.review !== 'owner' && rule.review !== 'ci-only') throw new Diagnostic(`Invalid review mode in ${where}. Use owner or ci-only.`);
    if (rule.review === 'ci-only' && rule.owners !== undefined) throw new Diagnostic(`Unexpected owners in ${where}. Remove owners from ci-only rules.`);
    // Picomatch accepts regex groups and alternation by default; treat these as literal path characters.
    const pattern = rule.path.replace(/[()|]/g, '\\$&');
    return {
      matches: picomatch(pattern, { dot: true, nonegate: true, noextglob: true, nobrace: true, windows: false }),
      review: rule.review,
      owners: rule.owners === undefined ? undefined : owners(rule.owners, where),
    };
  });
  return { owners: owners(root.owners, 'owner policy'), rules };
}

export function uncoveredPaths(policy: Policy, paths: Iterable<string>, supporters: Account[]): Uncovered[] {
  const identities = new Set<Owner>(supporters.flatMap(({ id, login }) => [id, login]));
  const uncovered: Uncovered[] = [];
  for (const path of new Set(paths)) {
    if (!repoPath(path)) throw new Diagnostic('Invalid changed path.');
    const rule = path === POLICY_PATH ? undefined : policy.rules.findLast(rule => rule.matches(path));
    if (rule?.review === 'ci-only') continue;
    const eligible = rule?.owners ?? policy.owners;
    if (!eligible.some(owner => identities.has(owner))) uncovered.push({ path, owners: eligible });
  }
  return uncovered;
}

import picomatch from 'picomatch';
import { parseDocument } from 'yaml';

export const POLICY_PATH = '.forgejo/owners.yml';
export type Owner = string | number;
export type ReviewMode = 'owner' | 'ci-only';
export type Account = { id: number; login: string };
export type Rule = { matches: (path: string) => boolean; review: ReviewMode; owners?: Owner[] };
export type Policy = { owners: Owner[]; rules: Rule[] };
export type Uncovered = { path: string; owners: Owner[] };

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object.');
  return value as Record<string, unknown>;
}

export function positiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function login(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]+$/.test(value);
}

export function account(value: unknown): Account {
  const item = record(value);
  if (!positiveInt(item.id) || !login(item.login)) throw new Error('Invalid Forgejo account.');
  return { id: item.id, login: item.login.toLowerCase() };
}

export function repoPath(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0') &&
    value.split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

function keys(value: Record<string, unknown>, allowed: string[], where: string) {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error(`Unknown key in ${where}.`);
}

function owners(value: unknown, where: string): Owner[] {
  if (!Array.isArray(value) || !value.length) throw new Error(`Expected a non-empty owner list in ${where}.`);
  return value.map((owner: unknown) => {
    if (positiveInt(owner)) return owner;
    if (login(owner)) return owner.toLowerCase();
    throw new Error(`Invalid owner in ${where}. Use a username or a positive account ID.`);
  });
}

export function parsePolicy(text: string): Policy {
  if (Buffer.byteLength(text) > 64 * 1024) throw new Error('Owner policy exceeds 64 KiB.');
  let parsed: unknown;
  try {
    const document = parseDocument(text, { uniqueKeys: true });
    if (document.errors.length || document.warnings.length) throw new Error('Invalid YAML.');
    parsed = document.toJS({ maxAliasCount: 0 });
  } catch {
    throw new Error('Invalid YAML in owner policy.');
  }
  const root = record(parsed);
  keys(root, ['owners', 'default', 'rules'], 'owner policy');
  if (root.default !== undefined && root.default !== 'owner') throw new Error('Only default: owner is supported.');
  const entries = root.rules === undefined ? [] : root.rules;
  if (!Array.isArray(entries)) throw new Error('Expected a list of rules.');
  const rules = entries.map((entry: unknown, index): Rule => {
    const where = `rule ${index + 1}`;
    const rule = record(entry);
    keys(rule, ['path', 'review', 'owners'], where);
    if (!repoPath(rule.path) || /[\\[\]{}\u0000-\u001f]/u.test(rule.path) ||
      rule.path.split('/').some(part => part !== '**' && part.includes('**'))) {
      throw new Error(`Invalid path glob in ${where}.`);
    }
    if (rule.review !== 'owner' && rule.review !== 'ci-only') throw new Error(`Invalid review mode in ${where}.`);
    if (rule.review === 'ci-only' && rule.owners !== undefined) throw new Error(`Unexpected owners in ${where}.`);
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
    if (!repoPath(path)) throw new Error('Invalid changed path.');
    const rule = path === POLICY_PATH ? undefined : policy.rules.findLast(rule => rule.matches(path));
    if (rule?.review === 'ci-only') continue;
    const eligible = rule?.owners ?? policy.owners;
    if (!eligible.some(owner => identities.has(owner))) uncovered.push({ path, owners: eligible });
  }
  return uncovered;
}

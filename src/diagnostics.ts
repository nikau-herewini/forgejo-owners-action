// Only action-authored messages may reach the runner log. Native errors can
// contain request URLs, credentials, response snippets, or local paths.
export class Diagnostic extends Error {}

export function detail(error: unknown): string {
  return error instanceof Diagnostic ? error.message : 'Unexpected internal error. Report this to the action maintainer.';
}

export function at<T>(stage: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw new Diagnostic(`${stage}: ${detail(error)}`);
  }
}

export function systemCode(error: unknown, allowed: readonly string[]): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error) || typeof error.code !== 'string') return;
  return allowed.includes(error.code) ? error.code : undefined;
}

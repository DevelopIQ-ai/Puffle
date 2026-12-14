/**
 * A path made only of `/`, `\`, and their URL encodings (`%2F`, `%5C`) is never
 * a route. Vercel's filesystem check folds `\` into `/` and collapses repeats,
 * so `/%5C%5C%5C` resolves onto the index handler; its launcher then requires
 * a page bundle named by the raw request path and reports MODULE_NOT_FOUND,
 * one 500 per scanner probe instead of a 404. A URL parses a literal `\` to
 * `/`, so middleware sees the same path either encoded or as repeats of `/`.
 */
export function isSeparatorOnlyPath(pathname: string): boolean {
  return /^\/(?:%5c|%2f|\\|\/)+$/iu.test(pathname);
}

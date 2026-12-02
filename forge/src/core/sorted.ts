/**
 * Sorts an array the caller just made. `toSorted` is ES2023: the `es2022` lib
 * does not declare it, and Herdr's runtime is not known to have it.
 */
export function sorted<T>(fresh: T[], compare: (a: T, b: T) => number): T[] {
  // oxlint-disable-next-line unicorn/no-array-sort -- `fresh` is ours to mutate.
  return fresh.sort(compare);
}

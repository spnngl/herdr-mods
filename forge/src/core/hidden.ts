import type { AccountId } from "./model";

/**
 * The accounts to hide so that only `id` shows; none when `id` already shows
 * alone, so a second click brings every account back.
 */
export function showOnly(
  all: readonly AccountId[],
  hidden: ReadonlySet<AccountId>,
  id: AccountId,
): ReadonlySet<AccountId> {
  const others = all.filter((one) => one !== id);
  const alone = !hidden.has(id) && others.every((one) => hidden.has(one));
  return new Set(alone ? [] : others);
}

/** `hidden` with `id` hidden, or shown again when it was hidden. */
export function toggleHidden(
  hidden: ReadonlySet<AccountId>,
  id: AccountId,
): ReadonlySet<AccountId> {
  const next = new Set(hidden);
  if (!next.delete(id)) next.add(id);
  return next;
}

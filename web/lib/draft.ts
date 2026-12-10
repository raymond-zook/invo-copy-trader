/**
 * Forms keep an editable copy (a draft) of values loaded from the server. Pages reload their data
 * whenever the bot reports activity, which on a busy bot is every few seconds, so a form must not
 * copy each reload over its draft: that threw away whatever the user was typing before they saved.
 *
 * mergeDraft decides, field by field, what a form shows after a reload: a field the user has changed
 * (it differs from the values the draft last synced with, or the user cleared it) keeps the edit;
 * every other field takes the server's new value. useDraft (lib/hooks.ts) applies it.
 */

/** Same value, compared as JSON: covers the numbers, strings, lists and small objects in settings. */
export function sameValue(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/**
 * base: the server values the draft last synced with; next: the server values just loaded;
 * draft: what the form holds now. Returns what the form should hold.
 */
export function mergeDraft<T extends Record<string, any>>(base: T, next: T, draft: T): T {
  const out: Record<string, any> = { ...next };
  for (const k of new Set([...Object.keys(base), ...Object.keys(draft)])) {
    const edited = has(draft, k) !== has(base, k) || !sameValue(draft[k], base[k]);
    if (!edited) continue;
    if (has(draft, k)) out[k] = draft[k];
    else delete out[k]; // the user cleared it (e.g. a per-trader override back to the default)
  }
  return out as T;
}

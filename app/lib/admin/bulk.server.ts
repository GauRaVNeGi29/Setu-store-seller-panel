/**
 * Acting on several selected rows at once. The page sends the chosen ids as
 * one JSON list ("ids"); each id goes through the same function a single row
 * uses, one after another, so every check and mail still happens per row.
 * The answer says how many were done and, by name, which weren't and why.
 */

export const BULK_MAX = 500;

/** The selected ids from a form: a JSON list of non-empty strings, without repeats, at most BULK_MAX. */
export function readIds(form: FormData): string[] {
  try {
    const raw: unknown = JSON.parse(String(form.get("ids") ?? "[]"));
    if (!Array.isArray(raw)) return [];
    return [...new Set(raw.filter((x): x is string => typeof x === "string" && x.length > 0 && x.length <= 100))].slice(0, BULK_MAX);
  } catch {
    return [];
  }
}

export type BulkResult = { ok: boolean; message?: string; error?: string; done: number; failed: number };

/**
 * Runs `each` for every id in turn and sums up. `label` names a row in the
 * message for the ones that weren't done ("Urban Store: already paused").
 * `doneText(n)` is the message for the ones that were.
 */
export async function runEach(
  ids: string[],
  each: (id: string) => Promise<{ ok: boolean; error?: string }>,
  doneText: (n: number) => string,
  label: (id: string) => string = (id) => id,
): Promise<BulkResult> {
  if (ids.length === 0) return { ok: false, error: "Select at least one first.", done: 0, failed: 0 };
  const failures: string[] = [];
  let done = 0;
  for (const id of ids) {
    try {
      const r = await each(id);
      if (r.ok) done++;
      else failures.push(`${label(id)}: ${r.error ?? "not done"}`);
    } catch (e) {
      failures.push(`${label(id)}: ${e instanceof Error ? e.message : "something went wrong"}`);
    }
  }
  if (!failures.length) return { ok: true, message: doneText(done), done, failed: 0 };
  const shown = failures.slice(0, 5).join("; ") + (failures.length > 5 ? `; and ${failures.length - 5} more` : "");
  return {
    ok: false, done, failed: failures.length,
    message: done ? doneText(done) : undefined,
    error: `${done ? `${doneText(done).replace(/[.!]?$/, ".")} ` : ""}Not done (${failures.length}): ${shown}`,
  };
}

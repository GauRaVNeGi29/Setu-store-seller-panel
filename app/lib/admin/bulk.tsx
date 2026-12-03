import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useFetcher } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";

/**
 * Select several rows of a list and act on them together. Each list puts a
 * checkbox in front of its rows (SelectBox), a select-all box in its header
 * (SelectAllBox), and a BulkBar above itself with the actions that make sense
 * there. useBulkAction sends the chosen ids to the page's action, shows the
 * outcome as a toast, and clears the selection when everything was done.
 */

/** Which rows are selected. Rows that leave the list (filtered out, deleted) drop out of the selection. */
export function useSelection(ids: string[]) {
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const selected = useMemo(() => ids.filter((id) => picked.has(id)), [ids, picked]);
  return {
    selected,
    count: selected.length,
    has: (id: string) => picked.has(id),
    toggle: (id: string) => setPicked((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    }),
    setAll: (on: boolean) => setPicked(on ? new Set(ids) : new Set()),
    clear: () => setPicked(new Set()),
    all: ids.length > 0 && selected.length === ids.length,
    some: selected.length > 0 && selected.length < ids.length,
    total: ids.length,
  };
}
export type Selection = ReturnType<typeof useSelection>;

const boxStyle = { width: 16, height: 16, margin: 0, cursor: "pointer", accentColor: "#303030", verticalAlign: "middle" } as const;

export function SelectBox({ sel, id, label }: { sel: Selection; id: string; label: string }) {
  return <input type="checkbox" style={boxStyle} checked={sel.has(id)} onChange={() => sel.toggle(id)} aria-label={`Select ${label}`} />;
}

export function SelectAllBox({ sel, label }: { sel: Selection; label: string }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { if (ref.current) ref.current.indeterminate = sel.some; }, [sel.some]);
  return (
    <input ref={ref} type="checkbox" style={boxStyle} checked={sel.all} disabled={sel.total === 0}
      onChange={() => sel.setAll(!sel.all)} aria-label={sel.all ? `Clear selection of ${label}` : `Select all ${label}`} />
  );
}

const linkButton = { border: 0, background: "none", padding: 0, color: "#005bd3", textDecoration: "underline", cursor: "pointer", font: "inherit", fontSize: 13 } as const;

/** The bar of actions for the selected rows. Shown only while something is selected; stays at the top while scrolling. */
export function BulkBar({ sel, noun, children }: { sel: Selection; noun: [string, string]; children: ReactNode }) {
  if (sel.count === 0) return null;
  return (
    <div role="region" aria-label={`Actions for selected ${noun[1]}`}
      style={{
        position: "sticky", top: 0, zIndex: 3, display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px 14px",
        margin: "0 0 10px", padding: "8px 12px", background: "#f3f3f3", border: "1px solid #d4d4d4", borderRadius: 10, fontSize: 13,
      }}>
      <b style={{ fontWeight: 600 }}>{sel.count} {sel.count === 1 ? noun[0] : noun[1]} selected</b>
      {!sel.all && <button type="button" style={linkButton} onClick={() => sel.setAll(true)}>Select all {sel.total}</button>}
      <button type="button" style={linkButton} onClick={sel.clear}>Clear</button>
      <span style={{ marginLeft: "auto", display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>{children}</span>
    </div>
  );
}

/**
 * Sends one action for the selected rows. On success: a toast and the
 * selection is cleared. When some rows weren't done, `error` says which and why
 * and they stay selected for another go.
 */
export function useBulkAction(sel: Selection) {
  // Any page action answer with ok / message / error will do (bulk.server's BulkResult is one).
  const fetcher = useFetcher<{ ok: boolean; message?: string; error?: string }>();
  const shopify = useAppBridge();
  const seen = useRef<unknown>(null);
  const data = fetcher.data;
  useEffect(() => {
    if (!data || seen.current === data || fetcher.state !== "idle") return;
    seen.current = data;
    if (data.message) shopify.toast.show(data.message);
    if (data.ok) sel.clear();
  }, [data, fetcher.state, shopify, sel]);
  return {
    busy: fetcher.state !== "idle",
    pending: fetcher.state !== "idle" ? String(fetcher.formData?.get("intent") ?? "") : "",
    error: data && !data.ok ? data.error ?? null : null,
    run: (intent: string, extra: Record<string, string> = {}) =>
      fetcher.submit({ intent, ids: JSON.stringify(sel.selected), ...extra }, { method: "POST" }),
  };
}

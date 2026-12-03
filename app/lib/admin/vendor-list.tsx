import { useMemo, useState } from "react";
import { Link } from "react-router";
import { ManageVendor } from "./manage";
import { inr, muted, plural, VENDOR_STATUS, vendorHref } from "./ui";

/**
 * The list on Vendors: find a vendor fast and see at a glance whether it needs
 * anything. Search, a status filter with counts, and a sort sit above one row
 * per vendor: who it is and its owner, its status, sales, what's waiting to ship, its
 * commission, what is left to do (a missing processing time or minimum shows
 * there), and Open / Manage. Processing time and minimum order are on the
 * vendor's own page.
 */
export type VendorRow = {
  id: string; vendorName: string; displayName: string; status: string; city: string;
  owners: string[]; people: number; active: number; deactivated: number;
  commission: string | null; minimumOrderValue: string | null; processing: { min: number; max: number } | null;
  rating: { average: string; count: number } | null;
  net: string | null; orders: number; unitsToShip: number; flags: string[];
};

const SORTS = {
  name: { label: "Name, A to Z", by: (a: VendorRow, b: VendorRow) => nameOf(a).localeCompare(nameOf(b)) },
  sales: { label: "Net sales, highest first", by: (a: VendorRow, b: VendorRow) => Number(b.net ?? 0) - Number(a.net ?? 0) },
  ship: { label: "Most to ship first", by: (a: VendorRow, b: VendorRow) => b.unitsToShip - a.unitsToShip },
  todo: { label: "Most to do first", by: (a: VendorRow, b: VendorRow) => b.flags.length - a.flags.length },
} as const;
type Sort = keyof typeof SORTS;

const nameOf = (v: VendorRow) => v.displayName || v.vendorName;

// Calm tints for the initial in front of each name, picked from the name so a vendor keeps its colour.
const TINTS = [["#e4f0e7", "#2f6b45"], ["#e6eefb", "#2b4f8f"], ["#f6ebdc", "#85561a"], ["#efe7f7", "#5d3a86"], ["#e3f1f3", "#22636b"], ["#f8e6e6", "#8c3333"]];
const tintOf = (name: string) => TINTS[[...name].reduce((n, c) => n + c.charCodeAt(0), 0) % TINTS.length];

const th = { padding: "10px 12px", fontSize: 12, fontWeight: 600, color: "#616161", textAlign: "left", whiteSpace: "nowrap", borderBottom: "1px solid #e3e3e3", background: "#f7f7f7" } as const;
const td = { padding: "12px", borderBottom: "1px solid #ebebeb", verticalAlign: "middle", fontSize: 13 } as const;
const small = { display: "block", fontSize: 12, marginTop: 2, ...muted } as const;
const warn = { color: "#8a5a12" } as const;
const control = { height: 34, padding: "0 10px", border: "1px solid #8a8a8a", borderRadius: 8, font: "inherit", fontSize: 13, background: "#fff", color: "#303030" } as const;

export function VendorList({ vendors, emptyText }: { vendors: VendorRow[]; emptyText: string }) {
  const [find, setFind] = useState("");
  const [status, setStatus] = useState<string>("any");
  const [sort, setSort] = useState<Sort>("name");

  const counts = useMemo(() => {
    const c: Record<string, number> = { any: vendors.length };
    for (const v of vendors) c[v.status] = (c[v.status] ?? 0) + 1;
    return c;
  }, [vendors]);

  const q = find.trim().toLowerCase();
  const shown = vendors
    .filter((v) => status === "any" || v.status === status)
    .filter((v) => !q || [v.displayName, v.vendorName, v.city, ...v.owners].some((t) => t.toLowerCase().includes(q)))
    .sort(SORTS[sort].by);

  if (vendors.length === 0) return <s-paragraph>{emptyText}</s-paragraph>;

  const filters = [{ id: "any", label: "All" }, ...Object.entries(VENDOR_STATUS).map(([id, s]) => ({ id, label: s.label }))];

  return (
    <div>
      <style>{`
        .vl-row:hover td { background: #fafafa; }
        .vl-chip:focus-visible, .vl-ctl:focus-visible { outline: 2px solid #005bd3; outline-offset: 1px; }
        .vl-name { color: #303030; font-weight: 600; text-decoration: none; }
        .vl-name:hover { text-decoration: underline; }
      `}</style>

      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10, margin: "0 0 14px" }}>
        <input
          className="vl-ctl" type="search" value={find} onChange={(e) => setFind(e.target.value)}
          placeholder="Search vendor, owner or city" aria-label="Search vendors"
          style={{ ...control, flex: "1 1 240px", maxWidth: 360 }}
        />
        <div role="group" aria-label="Show vendors by status" style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {filters.map((f) => {
            const on = status === f.id;
            const n = counts[f.id] ?? 0;
            if (f.id !== "any" && n === 0) return null;
            return (
              <button
                key={f.id} type="button" className="vl-chip" aria-pressed={on} onClick={() => setStatus(f.id)}
                style={{
                  height: 30, padding: "0 12px", borderRadius: 999, font: "inherit", fontSize: 13, cursor: "pointer",
                  border: `1px solid ${on ? "#303030" : "#d4d4d4"}`, background: on ? "#303030" : "#fff", color: on ? "#fff" : "#303030",
                }}>
                {f.label} <span style={{ opacity: 0.7, marginLeft: 2 }}>{n}</span>
              </button>
            );
          })}
        </div>
        <label style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 8, fontSize: 13, ...muted }}>
          Sort
          <select className="vl-ctl" value={sort} onChange={(e) => setSort(e.target.value as Sort)} style={control}>
            {Object.entries(SORTS).map(([id, s]) => <option key={id} value={id}>{s.label}</option>)}
          </select>
        </label>
      </div>

      <div style={{ overflowX: "auto", border: "1px solid #e3e3e3", borderRadius: 10 }}>
        <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 820 }}>
          <thead>
            <tr>
              <th style={th}>Vendor</th>
              <th style={th}>Status</th>
              <th style={{ ...th, textAlign: "right" }}>Net sales</th>
              <th style={{ ...th, textAlign: "right" }}>To ship</th>
              <th style={{ ...th, textAlign: "right" }}>Commission</th>
              <th style={th}>To do</th>
              <th style={th}><span style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)" }}>Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {shown.map((v) => {
              const [bg, fg] = tintOf(nameOf(v));
              const st = VENDOR_STATUS[v.status];
              return (
                <tr key={v.id} className="vl-row">
                  <td style={td}>
                    <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 260 }}>
                      <span aria-hidden="true" style={{ flex: "none", width: 34, height: 34, borderRadius: 8, display: "grid", placeItems: "center", background: bg, color: fg, fontWeight: 650, fontSize: 15 }}>
                        {nameOf(v).trim().charAt(0).toUpperCase()}
                      </span>
                      <span style={{ minWidth: 0 }}>
                        <Link className="vl-name" to={vendorHref(v.vendorName)}>{nameOf(v)}</Link>
                        <span style={small}>
                          {v.owners.length ? v.owners.join(", ") : <span style={{ color: "#a63a32" }}>No owner</span>}
                          {` · ${plural(v.people, "person", "people")}`}{v.deactivated ? ` (${v.deactivated} deactivated)` : ""}
                        </span>
                        <span style={small}>
                          {[v.city, v.rating && `★ ${v.rating.average} · ${plural(v.rating.count, "review")}`].filter(Boolean).join(" · ")}
                        </span>
                        {v.displayName && v.displayName !== v.vendorName && <span style={small}>Shopify vendor: {v.vendorName}</span>}
                      </span>
                    </div>
                  </td>
                  <td style={{ ...td, whiteSpace: "nowrap" }}><s-badge tone={st?.tone ?? "warning"}>{st?.label ?? v.status}</s-badge></td>
                  <td style={{ ...td, textAlign: "right", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                    {v.net !== null ? inr(v.net) : <span style={muted}>–</span>}
                    {v.orders > 0 && <span style={small}>{plural(v.orders, "order")}</span>}
                  </td>
                  <td style={{ ...td, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                    {v.unitsToShip ? <b>{v.unitsToShip}</b> : <span style={muted}>–</span>}
                  </td>
                  <td style={{ ...td, textAlign: "right", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                    {v.commission !== null ? `${Number(v.commission)}%` : <span style={warn}>Not set</span>}
                  </td>
                  <td style={{ ...td, minWidth: 170, maxWidth: 240 }}>
                    {v.flags.length === 0 ? (
                      <span style={{ color: "#2f6b45" }}>All set</span>
                    ) : (
                      <>
                        <s-badge tone="warning">{v.flags[0]}</s-badge>
                        {v.flags.length > 1 && (
                          <span style={small} title={v.flags.slice(1).join("\n")}>and {v.flags.length - 1} more</span>
                        )}
                      </>
                    )}
                  </td>
                  <td style={{ ...td, textAlign: "right", whiteSpace: "nowrap" }}>
                    <span style={{ display: "inline-flex", gap: 6 }}>
                      <s-button href={vendorHref(v.vendorName)}>Open</s-button>
                      <ManageVendor vendor={{ id: v.id, brand: nameOf(v), status: v.status }} />
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {shown.length === 0 && (
          <p style={{ margin: 0, padding: "18px 12px", fontSize: 13, ...muted }}>
            No vendor matches{q ? ` “${find.trim()}”` : ""}{status !== "any" ? ` with status ${VENDOR_STATUS[status]?.label ?? status}` : ""}.{" "}
            <button type="button" onClick={() => { setFind(""); setStatus("any"); }} style={{ border: 0, background: "none", padding: 0, color: "#005bd3", textDecoration: "underline", cursor: "pointer", font: "inherit" }}>
              Show all vendors
            </button>
          </p>
        )}
      </div>
      <p style={{ margin: "8px 2px 0", fontSize: 12, ...muted }}>
        {shown.length === vendors.length ? plural(vendors.length, "vendor") : `${shown.length} of ${plural(vendors.length, "vendor")}`}
      </p>
    </div>
  );
}

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useFetcher } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { plural, VENDOR_STATUS } from "./ui";
import type { ManageResult } from "./manage.server";

/**
 * "Manage" for one vendor: change its status, or delete it with everything
 * that belongs to it. Opens in a window over the page. Used on the Vendors
 * list and on a vendor's own page; the page's action does the work through
 * manageVendorAction.
 *
 * The window is placed on the page body, not where the button is: inside a
 * table cell it would take the cell's alignment and no-wrap text.
 */

type Vendor = { id: string; brand: string; status: string };

const noChange = () => () => {};
const ORDER = ["active", "pending", "paused"] as const;
const box = { border: "1px solid #e3e3e3", borderRadius: 10, padding: "12px 14px" } as const;
const small = { fontSize: 12.5, color: "#616161", lineHeight: 1.45 } as const;

export function ManageVendor({ vendor, label = "Manage", onDeleted }: { vendor: Vendor; label?: string; onDeleted?: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const act = useFetcher<ManageResult>();
  const look = useFetcher<ManageResult>();
  const shopify = useAppBridge();
  const [mode, setMode] = useState<"status" | "delete">("status");
  const [status, setStatus] = useState(vendor.status);
  const [typed, setTyped] = useState("");
  const [removePage, setRemovePage] = useState(true);
  const [tell, setTell] = useState(true);
  // The page body only exists in the browser; the window is added once there.
  const onPage = useSyncExternalStore(noChange, () => true, () => false);

  const open = () => {
    setMode("status");
    setStatus(vendor.status);
    setTyped("");
    dialog.current?.showModal();
  };
  const close = () => dialog.current?.close();

  // A finished action: say so, and close the window.
  const result = act.data && act.data.vendorId === vendor.id ? act.data : null;
  const seen = useRef<unknown>(null);
  useEffect(() => {
    if (!result || seen.current === result || act.state !== "idle") return;
    seen.current = result;
    if (result.ok && result.message) {
      shopify.toast.show(result.message);
      close();
      if (result.deleted) onDeleted?.();
    }
  }, [result, act.state, shopify, onDeleted]);

  const startDelete = () => {
    setMode("delete");
    setTyped("");
    look.submit({ intent: "vendor_footprint", vendorId: vendor.id }, { method: "POST" });
  };
  const fp = look.data?.vendorId === vendor.id ? look.data.footprint : undefined;
  const busy = act.state !== "idle";
  const confirmed = typed.trim() === vendor.brand.trim();
  const error = result && !result.ok ? result.error : null;

  return (
    <>
      <s-button variant="tertiary" onClick={open}>{label}</s-button>
      {onPage && createPortal(
      /* A click on the dimmed page around the window closes it; Esc does too. */
      /* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions */
      <dialog
        ref={dialog} aria-label={`Manage ${vendor.brand}`}
        onClick={(e) => { if (e.target === dialog.current && !busy) close(); }}
        style={{ width: "min(560px, calc(100vw - 32px))", maxHeight: "86vh", padding: 0, border: 0, borderRadius: 14, boxShadow: "0 20px 60px rgba(0,0,0,.28)", overflowX: "hidden", overflowY: "auto", boxSizing: "border-box", fontFamily: "Inter, -apple-system, BlinkMacSystemFont, \"San Francisco\", \"Segoe UI\", Roboto, \"Helvetica Neue\", sans-serif", fontSize: 13, lineHeight: 1.45, color: "#303030", textAlign: "left", whiteSpace: "normal" }}
      >
        <div style={{ padding: "18px 20px 14px", borderBottom: "1px solid #ebebeb", display: "flex", justifyContent: "space-between", gap: 12, alignItems: "flex-start" }}>
          <div>
            <div style={{ fontSize: 16, fontWeight: 650 }}>{mode === "delete" ? `Delete ${vendor.brand}` : vendor.brand}</div>
            <div style={{ ...small, marginTop: 2 }}>{mode === "delete" ? "This can't be undone." : `Now: ${VENDOR_STATUS[vendor.status]?.label ?? vendor.status}`}</div>
          </div>
          <button type="button" onClick={close} aria-label="Close" style={{ border: 0, background: "none", fontSize: 20, lineHeight: 1, cursor: "pointer", color: "#616161", padding: 4 }}>×</button>
        </div>

        <div style={{ padding: "16px 20px 18px", display: "grid", gap: 14 }}>
          {error && <s-banner tone="critical">{error}</s-banner>}

          {mode === "status" ? (
            <>
              <fieldset style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 8 }}>
                <legend style={{ fontSize: 13, fontWeight: 600, padding: 0, marginBottom: 8 }}>Status</legend>
                {ORDER.map((s) => (
                  <label key={s} style={{ ...box, display: "flex", gap: 10, alignItems: "flex-start", cursor: "pointer", borderColor: status === s ? "#303030" : "#e3e3e3", background: status === s ? "#fafafa" : "#fff" }}>
                    <input type="radio" name={`status-${vendor.id}`} value={s} checked={status === s} onChange={() => setStatus(s)} style={{ marginTop: 3 }} />
                    <span>
                      <span style={{ fontSize: 13.5, fontWeight: 600 }}>{VENDOR_STATUS[s].label}</span>
                      {s === vendor.status && <span style={{ ...small, marginLeft: 6 }}>(now)</span>}
                      <span style={{ ...small, display: "block", marginTop: 2 }}>{VENDOR_STATUS[s].help}</span>
                    </span>
                  </label>
                ))}
              </fieldset>
              <div style={small}>The vendor&apos;s owners get a mail when the status changes.</div>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <s-button onClick={close}>Cancel</s-button>
                <s-button variant="primary" onClick={() => act.submit({ intent: "vendor_status", vendorId: vendor.id, status }, { method: "POST" })}
                  {...(status === vendor.status ? { disabled: true } : {})} {...(busy ? { loading: true } : {})}>
                  Save status
                </s-button>
              </div>

              <div style={{ borderTop: "1px solid #ebebeb", paddingTop: 14, display: "flex", gap: 12, alignItems: "center", justifyContent: "space-between" }}>
                <div style={small}>
                  <b style={{ color: "#303030", fontWeight: 600 }}>Delete vendor</b><br />
                  Removes the vendor, every account of its people, and all its data in the app.
                </div>
                <s-button tone="critical" onClick={startDelete}>Delete…</s-button>
              </div>
            </>
          ) : (
            <>
              {!fp ? (
                <div style={small}>{look.state !== "idle" ? "Checking what belongs to this vendor…" : look.data?.error ?? "Checking what belongs to this vendor…"}</div>
              ) : (
                <>
                  <div style={{ ...box, borderColor: "#f1c4bd", background: "#fff6f4" }}>
                    <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>Deleted for good</div>
                    <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, lineHeight: 1.6 }}>
                      <li>{plural(fp.people, "seller account")} (owners and staff){fp.activePeople ? `: ${fp.activePeople} can sign in today and won't be able to` : ""}</li>
                      <li>Brand and business details, and {plural(fp.files, "uploaded file")} (logo, banner, GST, IEC, AD code)</li>
                      <li>{plural(fp.commissionRates, "commission rate")}, {plural(fp.reviews, "review")}, {plural(fp.changeRequests, "business change request")}</li>
                      {(fp.syncApp || fp.productPairs > 0) && <li>Inventory sync set-up{fp.productPairs ? ` and ${plural(fp.productPairs, "product pairing")}` : ""}</li>}
                      <li>{plural(fp.mails, "mail")} in the mail log, sign-in history, and activity entries about them</li>
                    </ul>
                  </div>
                  <div style={box}>
                    <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>Kept</div>
                    <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, lineHeight: 1.6 }}>
                      <li>The products and orders in Shopify{fp.orderLines ? ` (${plural(fp.orderLines, "order line")} under “${fp.vendorName}”)` : ""}. The vendor name then shows under Without portal access, where it can be set up again from scratch.</li>
                      <li>The collection of the vendor&apos;s products in Shopify.</li>
                      {fp.syncApp && <li>The sync app on the vendor&apos;s own store: ask them to uninstall it.</li>}
                    </ul>
                  </div>
                  <label style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 13 }}>
                    <input type="checkbox" checked={removePage} onChange={(e) => setRemovePage(e.target.checked)} style={{ marginTop: 3 }} />
                    <span>Also take the seller page off the store<br /><span style={small}>Deletes the vendor&apos;s seller listing and the logo and banner the app copied to the store. Kept if the Webkul app still uses it.</span></span>
                  </label>
                  <label style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 13 }}>
                    <input type="checkbox" checked={tell} onChange={(e) => setTell(e.target.checked)} style={{ marginTop: 3 }} />
                    <span>Mail the vendor&apos;s people that their account was closed{fp.activePeople ? ` (${plural(fp.activePeople, "person", "people")})` : ""}</span>
                  </label>
                  <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
                    <span>Type <b>{vendor.brand}</b> to confirm</span>
                    <input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false}
                      style={{ padding: "7px 9px", border: "1px solid #c9c9c9", borderRadius: 8, font: "inherit" }} />
                  </label>
                </>
              )}
              <div style={{ display: "flex", gap: 8, justifyContent: "space-between" }}>
                <s-button onClick={() => setMode("status")} {...(busy ? { disabled: true } : {})}>Back</s-button>
                <s-button tone="critical" variant="primary"
                  onClick={() => act.submit({ intent: "vendor_delete", vendorId: vendor.id, confirm: typed, ...(removePage ? { removeStorePage: "on" } : {}), ...(tell ? { tellPeople: "on" } : {}) }, { method: "POST" })}
                  {...(!fp || !confirmed ? { disabled: true } : {})} {...(busy ? { loading: true } : {})}>
                  Delete vendor and all its data
                </s-button>
              </div>
            </>
          )}
        </div>
      </dialog>,
      document.body,
      )}
    </>
  );
}

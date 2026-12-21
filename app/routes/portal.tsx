import { useRef, useState } from "react";
import type { LinksFunction, LoaderFunctionArgs, MetaFunction } from "react-router";
import { useLocation, Form, NavLink, Outlet, useLoaderData } from "react-router";
import db from "../db.server";
import { requireVendor } from "../lib/portal/context.server";
import { listToShip } from "../lib/portal/data.server";
import { IconBack, IconBox, IconClose, IconHome, IconMenu, IconOrders, IconOut, IconRupee, IconStar, IconStore, IconTag, IconTeam } from "../lib/portal/icons";
import { portalLinks, Wordmark } from "../lib/portal/ui";
import { canManagePeople } from "../lib/vendors/team.server";
import { tr } from "../lib/i18n/t";

/**
 * Signed-in vendor shell: sidebar on desktop; on phones and tablets a top bar
 * with a Menu button that slides the same sidebar in from the left (every
 * page is listed there), plus bottom tabs for the five most used pages.
 * Every child page also calls requireVendor itself.
 */

export const links: LinksFunction = portalLinks;
export const meta: MetaFunction = () => [{ title: tr("Setu Store vendor portal") }, { name: "robots", content: "noindex" }];

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const me = await requireVendor(request);
  const ship = await listToShip(db, { shop: me.shop, vendorName: me.vendor.vendorName });
  // Whether this person keeps the menu folded away. A plain preference, remembered in a cookie so the page arrives the right way round.
  const menuFolded = /(?:^|;\s*)vp_menu=folded(?:;|$)/.test(request.headers.get("Cookie") ?? "");
  return {
    menuFolded,
    vendor: me.vendor.displayName, name: me.user.name, email: me.user.email, toShip: ship.units, owner: canManagePeople(me),
    teamView: me.teamViewer ? { by: me.teamViewer.replace(/^admin:/, ""), as: me.user.name || me.user.email } : null,
  };
};

const NAV = [
  { to: "/portal", get label() { return tr("Home"); }, get long() { return tr("Dashboard"); }, Icon: IconHome, end: true },
  { to: "/portal/orders", get label() { return tr("Orders"); }, get long() { return tr("My orders"); }, Icon: IconOrders, end: false },
  { to: "/portal/ship", get label() { return tr("To ship"); }, get long() { return tr("What to ship"); }, Icon: IconBox, end: false },
  // Products: sidebar on desktop; on phones a link on the dashboard (five tabs fit, more don't).
  { to: "/portal/products", get label() { return tr("Products"); }, get long() { return tr("Products"); }, Icon: IconTag, end: false, noTab: true },
  { to: "/portal/earnings", get label() { return tr("Earnings"); }, get long() { return tr("Earnings"); }, Icon: IconRupee, end: false },
  { to: "/portal/profile", get label() { return tr("My brand"); }, get long() { return tr("My brand"); }, Icon: IconStore, end: false },
  // Reviews and Team stay in the sidebar; on phones Reviews is a link on the dashboard and Team a link on My brand (five tabs fit, more don't).
  { to: "/portal/reviews", get label() { return tr("Reviews"); }, get long() { return tr("Reviews"); }, Icon: IconStar, end: false, noTab: true },
  { to: "/portal/team", get label() { return tr("Team"); }, get long() { return tr("Team"); }, Icon: IconTeam, end: false, ownerOnly: true, noTab: true },
];

export default function PortalLayout() {
  const { vendor, name, email, toShip, owner, teamView, menuFolded } = useLoaderData<typeof loader>();
  const [chosenFolded, setFolded] = useState(menuFolded);
  // The bulk editor is a wide sheet: there the menu starts folded away, whatever was chosen elsewhere, and the page uses the full width.
  // Opening the menu there is for that visit only; it does not change what is remembered.
  const wide = useLocation().pathname === "/portal/products/edit";
  const [openOnWide, setOpenOnWide] = useState(false);
  const folded = wide ? !openOnWide : chosenFolded;
  const fold = () => {
    if (wide) { setOpenOnWide(!openOnWide); return; }
    const next = !chosenFolded;
    setFolded(next);
    document.cookie = `vp_menu=${next ? "folded" : "open"}; path=/portal; max-age=31536000; samesite=lax`;
  };
  const nav = NAV.filter((n) => owner || !("ownerOnly" in n));
  const count = (to: string) =>
    to === "/portal/ship" && toShip > 0 ? <span className="vp-count" aria-label={tr("{toShip} units to ship", { toShip })}>{toShip > 99 ? "99+" : toShip}</span> : null;

  // Phones and tablets: the menu slides in from the left over the page, and goes away again on a choice, on Close, on Escape or on a tap beside it.
  const [open, setOpen] = useState(false);
  const closeButton = useRef<HTMLButtonElement>(null), menuButton = useRef<HTMLButtonElement>(null);
  const openMenu = () => { setOpen(true); requestAnimationFrame(() => closeButton.current?.focus()); };
  const closeMenu = (backToButton = true) => { setOpen(false); if (backToButton) menuButton.current?.focus(); };

  return (
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- Escape closes the menu from wherever the focus is inside it
    <div className={`vp-app${folded ? " vp-app--folded" : ""}${wide ? " vp-app--wide" : ""}${open ? " vp-app--menu-open" : ""}`} onKeyDown={(e) => { if (e.key === "Escape" && open) closeMenu(); }}>
      <aside className="vp-side" id="vp-side" aria-label={tr("Portal")}>
        <div className="vp-side-top">
          <Wordmark />
          <button className="vp-side-close" type="button" ref={closeButton} onClick={() => closeMenu()} aria-label={tr("Close the menu")}><IconClose /></button>
          <button className="vp-side-fold" type="button" onClick={fold} aria-expanded={!folded} aria-controls="vp-side" aria-label={folded ? tr("Show the menu") : tr("Fold the menu away")} title={folded ? tr("Show the menu") : tr("Fold the menu away")}>
            <IconBack />
          </button>
        </div>
        <div className="vp-vendor">
          <b>{vendor}</b>
          <span>{tr("Selling on Setu Store")}</span>
        </div>
        <nav className="vp-nav" aria-label={tr("Main")}>
          {nav.map(({ to, long, Icon, end }) => (
            <NavLink key={to} to={to} end={end} title={folded ? long : undefined} onClick={() => closeMenu(false)}>
              <Icon />
              <span className="vp-nav-label">{long}</span>
              {count(to)}
            </NavLink>
          ))}
        </nav>
        <div className="vp-side-foot">
          <div className="vp-who">
            {name && <b>{name}</b>}
            {email}
          </div>
          <Form method="post" action="/portal/logout">
            <button className="vp-btn vp-btn--text" type="submit" title={folded ? tr("Sign out") : undefined}><IconOut /><span className="vp-nav-label">{tr("Sign out")}</span></button>
          </Form>
        </div>
      </aside>

      <button className="vp-scrim" type="button" tabIndex={-1} aria-label={tr("Close the menu")} onClick={() => closeMenu()} />

      <header className="vp-topbar">
        <button className="vp-menu-btn" type="button" ref={menuButton} onClick={openMenu} aria-expanded={open} aria-controls="vp-side" aria-label={tr("Menu")}><IconMenu /></button>
        <Wordmark sub={vendor} />
        <Form method="post" action="/portal/logout">
          <button className="vp-btn vp-btn--quiet" type="submit" style={{ minHeight: 38 }}>{tr("Sign out")}</button>
        </Form>
      </header>

      <main className="vp-main" id="main">
        <div className="vp-page">
          {teamView && (
            <div className="vp-teamview" role="status">
              <p>
                <b>{tr("Setu Store team view of {vendor}", { vendor })}</b>
                <span>{tr("You're seeing what {person} sees. Read-only: nothing can be changed here. Ends after an hour.", { person: teamView.as })}</span>
              </p>
              <Form method="post" action="/portal/logout">
                <button className="vp-btn vp-btn--quiet" type="submit">{tr("Leave team view")}</button>
              </Form>
            </div>
          )}
          <Outlet />
        </div>
      </main>

      <nav className="vp-tabs" aria-label={tr("Main")}>
        {nav.filter((n) => !("noTab" in n)).map(({ to, label, Icon, end }) => (
          <NavLink key={to} to={to} end={end}>
            <Icon />
            {label}
            {count(to)}
          </NavLink>
        ))}
      </nav>
    </div>
  );
}

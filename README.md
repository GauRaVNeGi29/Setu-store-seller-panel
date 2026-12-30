# Setu Store Vendor Portal

Custom Shopify app that will give Setu Store's vendors a secure place to see their own orders, shipments and earnings, replacing the vendor side of Webkul step by step.

**Status: Stages 1–4 – development only (dev store).**

- **Stage 1:** the app copies every order line into its own database, filed by vendor, kept current by order webhooks.
- **Stage 2:** the team sets up vendors and invites the emails allowed in (Shopify admin → the app → a vendor → *Vendor portal access*), and approves self sign-ups (*Vendors → Sign-ups*).
- **Stage 3:** vendors create an account at `/portal/signup` and sign in with email + password at `/portal/login`; *Forgot password* emails a reset link. Someone the team invites gets a mail with a link to choose a password; anyone else signs up and waits for approval.
- **Stage 4:** vendors see *My orders*, each order's detail (their items only), *What to ship* and *My brand*.

## Safety rules

- Development uses **only** the dev store `seller-panel-dev.myshopify.com`.
- The app refuses any shop not listed in `ALLOWED_SHOPS` (see `app/lib/guard.server.ts`). The live store `q0zr1f-0m.myshopify.com` is never listed during development.
- Read-only Shopify access: `read_orders, read_products, read_metaobjects, read_merchant_managed_fulfillment_orders`. No theme or write scopes.
- Never run `shopify app config link` or `deploy` against the live store until a production stage is explicitly approved.

## What the app contains

| Part | File |
| --- | --- |
| Order → vendor lines (pure logic) | `app/lib/orders/map.ts` |
| Re-read orders from Shopify, save, full resync | `app/lib/orders/sync.server.ts` |
| Webhook burst queue | `app/lib/orders/queue.server.ts` |
| Order webhooks (create, update, cancel, fulfil, refund, delete) | `app/routes/webhooks.orders.tsx` |
| Team screens in Shopify admin (see *The app in Shopify admin* below) | `app/routes/app.*.tsx`, `app/lib/admin/` |
| Store guard | `app/lib/guard.server.ts` |
| Database | `prisma/schema.prisma` (VendorOrderLine, SyncState, AuditLog) |
| Vendor records and access (team) | `app/lib/vendors/vendors.server.ts`, `app/routes/app.vendor.tsx` |
| Sign-up, sign-in, password reset, sessions | `app/lib/portal/auth.server.ts`, `app/routes/portal_.*.tsx` |
| Sign-up approval (team) | `app/routes/app.signups.tsx` |
| Vendor portal pages | `app/routes/portal*.tsx`, `app/lib/portal/data.server.ts` |
| Store listing (vendor details, seller collections, Brands page) | `app/lib/storefront/`, `extensions/setu-vendor-details/`, `tests/storefront/` |
| Reviews (rules, seller page, team controls) | `app/lib/reviews/`, `app/routes/portal.reviews.tsx`, `app/routes/app.vendor.tsx` |
| Store settings (delivery time) | `app/routes/app.orders.tsx`, `app/lib/settings/`, `app/lib/vendors/shipping.ts` |
| Recommendations on the storefront (see *Recommendations* below) | `app/lib/discovery/`, `app/routes/app.recommendations.*`, `api.events`, `proxy.recs`, `proxy.visitor`, `extensions/` |
| Vendor products, step 1 of 7 (no pages yet): status rules, Shopify product layer, product index, product webhooks | `app/lib/products/`, `app/routes/webhooks.products.tsx` |
| Tests (968): order mapping, sync, passwords, sign-up, approval, reset, sessions, vendor isolation through the real pages, vendor status and delete, vendor products, the vendor's product list, CSV export, product form and CSV import, the team's product review | `tests/` |

## The app in Shopify admin

Each page is laid out the same way: tabs under the title, the main numbers, then tables.

| Page | Route | What is there |
|---|---|---|
| **Dashboard** | `/app` | Alerts (each links to where it is dealt with), the main numbers for vendors, shipping, delivery time and reviews, a sales report for the last 30 days with the top vendors, and recent activity in plain words. Nothing is changed from here. |
| **Vendors** | `/app/vendors`, `/app/signups`, `/app/vendor?name=` | Tabs: *All vendors* (one row per vendor: name, owner, city and rating, status, net sales, units to ship, commission, what's left to do, *Open* and *Manage*; search, filter by status, sort by name, sales, to ship or to do; tick vendors to set one status, update their store listings or delete them together — deleting asks for “delete N vendors” typed), *Needs attention*, *Sign-ups* (approve or decline, one at a time or ticked together), *Without portal access* (Shopify vendors with orders but no account). *Tools*: update all store listings. *Open seller panel* (top right, also on the Dashboard) opens the sellers' sign-in page in a new tab. One vendor's page holds its people, commission, details, store listing, reviews and order lines. *Manage* (each row, and *Change status or delete* on the vendor's page) sets the status — **Active**, **Needs approval** (its people can sign in but see only that the account is under review) or **Paused** (nobody can sign in) — or deletes the vendor: its seller accounts, details, files, commission rates, reviews, sync set-up, mail log, sign-in history and activity go for good; Setu Store's products, orders and collection stay, and the seller page comes off the store unless the Webkul app still uses it. Deleting needs the vendor's name typed exactly. |
| **Shipping and orders** | `/app/orders` | Tabs: *Shipping* (waiting to ship by vendor, the store's delivery time, each seller's processing time and total), *Sales by vendor*, *Order sync*. |
| **Reviews** | `/app/reviews` | Tabs: *All reviews* (every seller; narrow by seller, status or stars; hide with a reason, show again; tick several to hide or show them together), *By seller* (rating and counts). |
| **Recommendations** | `/app/recommendations` | Tabs: *Tracking* (is the tracking pixel on, are events arriving), *Visitors* (who has been browsing, their interests, what they would be shown and why), *First-time visitors* (heading and hand-picked products of the main row), *Logged-in customers* (their heading), *Catalogue* (how well the clean-up of types, materials and stones covers the store). |
| **Mail** | `/app/mail` | Tabs: *Mails* (every mail the app sends: when, to whom, on or off, its words, send a test), *Log* (every mail and what happened to it; send again, one or several ticked), *Team addresses* (who gets the team's mails), *Settings* (Resend key, sender, reply address, Test or Live, test list, webhook secret, and a check of them against Resend). |
| **Settings** | `/app/settings` | Tabs: *Sign-in pages* (brand colour and wording of the portal's sign-in, registration and password pages, with a preview), *Seller terms* (write, publish and track the Seller Terms and Conditions), *Other settings* (links to the settings that live on other pages). |
| **Language / Translations** | `/app/translations` | Every label, heading, button, hint and message of the Vendor Panel, in collapsible sections by part of the panel. Each line shows its key and a box with the wording in use; the team types its own wording and saves. Search, "only my own wording", and "use the built-in wording" per text or per section. |

Shared pieces (tabs, number tiles, the review row) are in `app/lib/admin/ui.tsx`; the Dashboard's data in `app/lib/admin/dashboard.server.ts`.
`tests/admin.render.db.test.ts` draws every page from its real loader data and writes plain-HTML copies to `.cache/admin-preview/`.

## First-time setup on your PC

1. **Create the dev app.** Dev Dashboard (dev.shopify.com) → Apps → Create app → name it **Setu Store Vendor Portal – DEV**.
2. **Allow order data.** In that app: API access → Protected customer data access → select *Protected customer data* and give a reason (e.g. "Show vendors their own orders"). Without this, Shopify refuses order webhooks and order reads. Stage 1 does not request customer name/address fields.
3. **Install and link.**
   ```bash
   git clone https://github.com/GauRaVNeGi29/Setu-store-seller-panel.git
   cd Setu-store-seller-panel
   npm install
   npm run config:link      # choose "Setu Store Vendor Portal – DEV"; this fills client_id in shopify.app.toml
   ```
4. **Local database.** Any Postgres works. Easiest: a free Neon project named `setu-vendor-portal-dev` (separate from the Import Duties database). Copy `.env.example` to `.env` and set `DATABASE_URL` (Neon's pooled address), `DIRECT_URL` (the direct address, used only for migrations) and `ALLOWED_SHOPS=seller-panel-dev.myshopify.com`.
5. **Run.**
   ```bash
   npm run dev              # shopify app dev; pick seller-panel-dev.myshopify.com when asked
   ```
   Open the app from the dev store admin. On first open it copies all orders. The app opens on the **Dashboard**; **Shipping and orders → Sales by vendor** should show:

   | Vendor | Orders | Units sold | Gross | Refunded | Net | Units to ship |
   | --- | --- | --- | --- | --- | --- | --- |
   | Ashnur | 3 | 10 | ₹1,875 | ₹0 | ₹1,875 | 10 |
   | Urban Store | 5 | 51 | ₹3,550 | ₹75 | ₹3,475 | 33 |

6. **Check live updates.** In the dev store, fulfil the Ashnur candle on #1004. Within a few seconds Ashnur's "Units to ship" drops from 10 to 7.

## Trying the vendor portal (dev store)

1. In `.env`: `PORTAL_SHOP=seller-panel-dev.myshopify.com` and `PORTAL_DEV_SHOW_EMAILS=true` (shows the would-be reset email on the page, since no email service is set up yet).
2. `npm run dev`, open the app in the dev store admin.
3. **Invited vendor:** click a vendor (e.g. Ashnur) → *Set up portal access* → add an email. They are mailed a link to choose a password; after that they sign in and see *My orders*. While mail is in Test and the address isn't on the test list, open `<trycloudflare address>/portal/signup` in a private window and fill in the form with that email: the page shows the link (development only).
4. **New vendor:** sign up with an email nobody invited → *under review*. In the app, *Vendors → Sign-ups* → choose the Shopify vendor name → *Approve*. Refresh the portal → their orders appear.
5. **Forgot password:** `/portal/forgot` → the page shows the reset link (development only) → choose a new password.

What vendors never see: other vendors' items, an order's grand total, the buyer's name, email, phone or address. Applicants waiting for approval see no order data at all.

## Reviews

Buyers rate a seller from 1 to 5 stars, with an optional comment. Code: `app/lib/reviews/`.

- **Who can review:** only a buyer with a shipped, not-cancelled order from that seller. One review per buyer per seller; sending another replaces it.
- **Seller portal:** *Reviews* shows the rating, a breakdown by stars and every review. Sellers can read but not change them, and never see who the buyer is (only the name the buyer chose, and the order number).
- **Shopify app:** the vendor page lists the reviews; the team can hide one with a reason (the seller sees the reason) or show it again. Hidden reviews aren't counted. The **Reviews** page lists every seller's reviews with the same controls; *Vendors* shows each rating.
- **Store listing:** the average and the number of reviews are copied to the seller's Marketplace seller entry (`rating`, `review_count`) for the theme.
- **Not built yet:** the storefront form where buyers leave a review. Until then, `npm run reviews:sample` adds clearly labelled sample reviews on the development store only (`npm run reviews:sample -- remove` takes them out).

## Seller terms and the sign-in pages (Settings)

Code: `app/lib/terms/`, `app/lib/settings/look*.ts`, `app/routes/app.settings.tsx`, `app/routes/portal_.terms*.tsx`.

- **Seller Terms and Conditions** are written on *Settings → Seller terms* as plain text (`#` starts a section heading, `-` a list point; never HTML). A draft is private to the team. **Publish** makes a new numbered version that is never changed afterwards. Text with `[square brackets]` left in it can't be published. "Start from an outline" fills an empty draft with a starting outline; it is not legal advice.
- **Registering:** with a version published, the registration form shows an "I accept" tick and opens the terms in a window over the page (`<dialog>`; without scripts the link opens `/portal/terms`). The account is created only if the tick is for the version in effect; the server checks this, not just the browser. With nothing published, registration is as before.
- **People who already have an account** are taken to `/portal/terms/accept` when they next open the portal, if a version published with "ask everyone to accept" is newer than what they accepted. Nothing else in the portal opens until they accept or sign out. The first version always asks everyone; a later one can be published as a small correction that asks nobody again. The team's read-only view of a seller's portal is never asked.
- **What is kept:** each acceptance with its version, time, IP address and browser, and whether it was at registration or at sign-in (`TermsAcceptance`). *Settings → Seller terms* shows every version, how many people accepted it, and who still has to.
- **Sign-in pages:** *Settings → Sign-in pages* sets the brand colour (side panel and buttons), the small label under "Setu Store", the side panel's headline, points and bottom line, the titles and introductions of the sign-in and registration pages, and a help line. Empty fields use the built-in wording. A colour too light for white text is refused. The rest of the portal keeps its own colours.

## The Vendor Panel's wording (Language / Translations)

Code: `app/lib/i18n/` (`t.ts`, `texts.server.ts`, `catalog.json`), `scripts/portal-texts.ts`, `app/routes/app.translations.tsx`, `app/root.tsx`.

- **In the code** every written text of the Vendor Panel goes through `tr("Built-in text")`, or `tr("Page {page} of {pages}", { page, pages })` when it carries values. The built-in text is the default, so nothing changes until the team writes its own wording. Product names, seller names, order data, country names, suggested brand values, import-file column names and anything else that is stored or a file format are never passed through `tr()`.
- **`tr()` runs when a page is drawn or a request is handled, never while a file loads.** Constants at the top of a file use a getter (`get label() { return tr("…"); }`), or `tm("…")` to mark the text and `tr(CONSTANT)` where it is shown.
- **The list of texts** (`app/lib/i18n/catalog.json`) is built by reading the code: `npm run texts`. Run it after adding or rewording a text. A test fails when the saved list is behind the code, and the script refuses a `tr()` that is not a plain string, runs while a file loads, or is in a file that has no section yet (add the file to `WHERE` in `scripts/portal-texts.ts`).
- **The team's wording** is stored per shop in `PortalText`, one row per changed text, keyed by the built-in text. Rewording a built-in text in the code therefore orphans the team's wording for it; the page lists such wording under "Wording that is no longer used".
- **Reaching the panel:** every portal request loads the wording first (`portalTexts()` in `app/lib/portal/context.server.ts`, used by `requireVendor`/`requireUser` and the sign-in pages), and the root loader sends the changed texts to the browser. A server keeps what it read for up to 15 seconds, so a change shows within that time; a page already open picks it up on its next navigation.
- **Rules on save:** plain text only (the panel draws it as text, never as HTML), up to 1,000 characters, and only the values the built-in text has (`{count}` and so on).
- **Not part of it:** the sign-in page texts under *Settings → Sign-in pages*, the seller terms, and the mails (their words are on the *Mail* page).

## Mail

The app mails sellers and the Setu Store team when something happens. Code: `app/lib/mail/`.

- **Service:** [Resend](https://resend.com).
- **Settings are entered in the app:** *Mail → Settings* holds the Resend key, the sender name and address, the reply address, Test or Live, the test list and the webhook signing secret. A value saved there is used at once, in place of the same value in `.env` (`RESEND_API_KEY`, `PORTAL_EMAIL_FROM`, `PORTAL_EMAIL_REPLY_TO`, `MAIL_MODE`, `MAIL_ONLY_TO`, `RESEND_WEBHOOK_SECRET`); a field left empty falls back to `.env`. The key and the secret are stored encrypted (AES-256-GCM, key derived from `SHOPIFY_API_SECRET`, or `MAIL_SETTINGS_KEY` if set) and are never sent back to the browser. Changing that server secret makes saved keys unreadable; the page says so and asks for them again. Code: `config.server.ts`.
- **Check these settings** (same tab) asks Resend whether the key works and whether the sender's domain is verified, and says who would really get mail. It sends nothing.
- **The mails:** all in one file, `templates.ts`: who each is for, when it goes out, its words and an example. To sellers: account (sign-up received / approved / declined, added by the team, staff invite, password reset, password changed, sign-in paused, access changed, vendor paused / under review / active, account closed), profile (business change sent / approved / declined, details changed by the team, commission rate), orders (new order, order changed, order not shipped in time) and reviews (new, hidden, shown again). To the team: sign-up waiting, business change waiting, low review, orders past their processing time, and what broke (orders stopped copying, store update failed, a seller's address bouncing).
- **Order mails:** one mail per order per vendor, to everyone active on that vendor's team, listing only that vendor's items and quantities. Sent when Shopify reports the order (the webhook path); a full resync mails nobody. A change (cancelled, refunded, items edited) mails once per change; marking as shipped mails nobody.
- **What mails never contain:** order totals, the buyer's name, email, phone or address. Password-reset and invite links are sent but never kept in the log.
- **Queue:** `queueMail` writes the mail and returns; a timer hands waiting mails to Resend every minute. A mail that fails for a passing reason is tried again after 1, 5, 30 and 120 minutes, then marked failed (the Dashboard shows an alert; *Mail → Log* can send it again). The same event never mails the same address twice.
- **Daily check** (from 9:00 India time): orders still unshipped after the vendor's processing time remind that vendor once per order and go to the team as one list. Mails older than 180 days leave the log.
- **Test and Live.** Without a Resend key nothing is sent: mails are only kept in the log ("Not sent"). With a key, *Mail → Settings* decides who gets mail. **Test** (where every setup starts): only the addresses or `@domains` on the test list; everything else stays in the log. **Live**: every seller and the team. The choice works the same on a PC and on a host, and each switch is recorded in the activity log.
- **Reset links:** the forgot-password page sends at most 10 links an hour to one address, so it can't be used to flood an inbox.
- **Delivered / Bounced:** add a webhook in Resend pointing at `https://<app address>/webhooks/resend` (events: delivered, bounced, failed, complained) and save its signing secret under *Mail → Settings*. Unsigned reports are refused.
- **Team addresses** are entered on *Mail → Team addresses* in the app, not in code or environment variables.

## Vendor details on the storefront (product page)

The app copies each vendor's public brand details into the store's **Marketplace seller** entry
(`marketplace_seller` metaobject): brand name, short description, description, logo, banner and minimum
order value. The cart already reads the minimum from there. Business documents never leave the app.

- **When:** a seller saves *My brand*, or the team saves *Details* on the vendor page. *Update store listing*
  (vendor page) and *Update all store listings* (Vendors → Tools) run it by hand. A failed update never undoes the save;
  the reason shows on the vendor page.
- **Fields:** the app adds any missing fields to the definition (`display_name`, `short_description`,
  `description`, `logo`, `banner`). It never changes `collection` or `webkul_seller_id`, and never blanks a
  minimum the app doesn't have yet. Code: `app/lib/storefront/listing.server.ts`.
- **Theme:** the *Vendor details* theme app extension (`extensions/setu-vendor-details`) fills two placeholders,
  the same way Webkul's script fills its own:
  ```html
  <div class="setu-vendor-header"></div>        <!-- logo, name (links to the seller collection), Min ₹ -->
  <div class="setu-vendor-description"></div>   <!-- description and "Shop all from …" -->
  ```
  It also offers *Vendor header* and *Vendor description* blocks for the theme editor.

### Brands page and seller product pages

- **Seller's product page** = a collection of the seller's products, linked on the seller's Marketplace seller entry (`collection`).
  A collection already on the entry is never changed. When the entry has none, the listing update links one: an existing
  collection with the seller's handle that holds exactly the seller's products, or a new automatic collection
  ("Vendor is X"), published to the online store. Needs the `write_products` and `write_publications` scopes.
- **Seller header** on that collection page: banner, logo, name, rating, minimum, arrival dates, brand values, description. By default the
  app embed adds it at the top of the page and hides the theme's own collection title there; or place
  `<div class="setu-seller-header"></div>` yourself (setting *Seller header on a seller's collection*).
- **Brands page**: every seller with logo, name, minimum, rating and a row of products ending in "View all N products";
  sort, search and pages run in the browser. It shows on the page whose handle is set in the embed (default `brands`):
  ```html
  <div class="setu-all-brands"></div>
  ```
  With no placeholder on that page, the list adds itself at the end of the page content.
- **Shipping time in the cart** (*Shipping time* block, cart page; theme editor → Cart → add block → Apps). "Arrives by
  10 to 20 March": today + the longest processing time among the sellers in the cart + the store's delivery time
  (from = largest shortest-processing + shortest delivery; to = largest longest-processing + longest delivery). "View
  more" opens the breakdown: each seller with its item count and processing time (the slowest marked *Longest*; a
  seller without one says *Not given* and isn't counted), then longest processing, delivery after dispatch and the total.
  Liquid only (`snippets/setu-cart-times.liquid`, `setu-days.liquid`, `assets/setu-cart.css`), so it redraws with the
  cart section whenever the cart changes. Hidden when the store has no delivery time or no seller in the cart has a
  processing time (the theme editor says why). Settings: title, start opened, item counts, border.
- **Seller facts** under the name: city and country (`location`), joining date (`joined_on`, the day the seller was added to
  the panel) and the number of products. The street address is never copied to the store.
- **Ratings and reviews** under the seller's product listing (added to the end of the page content, or wherever the theme
  has `<div class="setu-seller-reviews"></div>`; also the *Seller reviews* block). Left: the rating, "Brand rating (N
  reviews)" and a bar with a count for each number of stars. Right: the reviews (stars, words, date • name • the buyer's city and country, then "Purchased products:" as pictures linked to each product), a sort
  menu (Newest, Highest rated, Lowest rated; `&sort=`) and "Show more reviews". The rating in the seller header links to
  it. Reviews are fetched when the buyer scrolls near them (`setu-reviews.js`). A signed-in buyer whose order
  from the seller has shipped gets "Write a review" and a form (1–5 stars, tick boxes for the products they bought from
  the seller, comment, name to show; `setu-review-form.js`). A review can be about several products
  (`VendorReviewItem`, up to 20); their current title, picture and page come from Shopify when the reviews are shown and
  are remembered for ten minutes (`app/lib/reviews/products.server.ts`). A product with no picture, or one that is
  archived or deleted, shows as its name in words. The buyer's city and country come from the address on the order that
  lets them review (`order.displayAddress`, read by the app when the review is sent; never from the browser; never the
  street) and are kept in `VendorReview.buyerLocation`. Reading addresses needs the app's **protected customer data**
  access for the address field: development stores don't enforce it; for a live store, select it in the Dev Dashboard
  (app → Settings → Access requests → Protected customer data). Without it reviews still save, with no place shown. It talks to the app through the
  store's **app proxy** (needs the `write_app_proxy` scope): `/apps/setu-seller/reviews` → `app/routes/proxy.reviews.tsx`. Shopify signs the request and says
  which customer is signed in; the buyer's orders are read from Shopify (`orders(query: "customer_id:…")`) and matched
  against the seller's shipped order lines, so nothing about who bought what is taken from the browser. The app has to be
  running for the reviews to load; until then the section shows the rating and count the store already holds.
- **Under the seller's name, two lines:** rating · city and country · joining date · number of products, then
  `Rs. 1,000.00 minimum · Arrives Dec 10 – Dec 17`.
- **Arrival dates:** today + the seller's *processing time* + the store's *delivery time*, shown only as dates (the day
  counts themselves are not shown). Processing time is the days the seller needs to make or ready an order, a range the
  seller sets under My brand → Brand details (the team can change it on the vendor's page); it is copied to the seller's
  entry (`processing_days_min`, `processing_days_max`). Delivery time is one range for the whole store, set by the team on
  **Shipping and orders** in the app and kept as two app-data metafields on the app's installation
  (`setu_seller.delivery_days_min` / `_max`), which only this app can change and which Liquid reads as
  `app.metafields.setu_seller.…`. No date is shown unless both are known.
- **Brand values** on the seller page: up to five short tags the seller picks under My brand → Brand details ("Women
  owned", "Eco-friendly"; one-tap choices or their own words; the team can edit them on the vendor's page). Shown as
  pills (no visible label; the list is named "Brand values" for screen readers) under the minimum line, where the short description used to be. Kept in
  `Vendor.brandValues`, copied to the seller's entry as `brand_values` (a list). Rules: `app/lib/vendors/values.ts`.
  The short description is no longer shown on the seller page or under the vendor name on product pages; it is only the
  fallback "about the seller" text on a product page when a seller has no full description.
- **Description box** on the seller page: the seller's full description in a bordered light grey box (`#f7f7f7`) across the header's width.
  It opens two lines tall with *See more*, and *See less* folds it again (`setu-about.js`). A description that fits in two
  lines gets no button; without the script the whole description shows.
- Blocks for the theme editor: *All brands* and *Seller page header*.
- Limits: 250 sellers on the Brands page; up to 12 products per seller row.
- Checks: `npm run test:storefront` renders the real snippets with LiquidJS and mock data and drives them in Chromium.

**Turning it on (dev store):**
1. `npm run dev -- --theme 189269180525` (the theme that holds the placeholders; without `--theme` the CLI uploads
   a Dawn copy to host the extension). Accept the new permissions when the app opens (store content and files).
2. In the app: *Vendors* → *Tools* → *Update all store listings*.
3. Online Store → Themes → Customize → App embeds → switch on **Vendor details** → Save.

### Security rules (enforced on the server, covered by tests)

- Passwords: at least 10 characters, not all digits, not the email name; stored as scrypt hashes with a random salt.
- 5 wrong passwords lock that email for 15 minutes; 30 failures per IP per hour block the IP; 5 sign-ups per IP per hour. The visitor's address is read from the end of `X-Forwarded-For`, or only from the header named in `CLIENT_IP_HEADER`, because anything earlier in that list is whatever the visitor sent (`app/lib/portal/client-ip.server.ts`).
- An invited account opens only through the link mailed to its address. Filling in the sign-up form with an invited email opens nothing: it sends that link again. Links last 7 days, and all of them stop working once a password is set.
- The vendor link (which Shopify vendor's orders someone sees) is set only by the team: by inviting the email, or by approving a sign-up. Nothing a vendor types can set it.
- Reset links: random token (only its hash stored), single use, 30 minutes; a reset ends every session. "Forgot password" answers the same for unknown emails.
- Sessions: random token in an `HttpOnly; Secure; SameSite=Lax` cookie, only its hash stored; end after 12 h idle, 7 days, sign-out, password reset, or when the team pauses the vendor, declines the sign-up or removes the person.
- Every portal query is filtered by the signed-in vendor from the session. Another vendor's order returns the same "not found" as an order that doesn't exist. Portal pages can't be framed and aren't cached.

## Vendor products and approval (being built)

Vendors will add and edit their own products in the seller panel, and the team approves them in the admin app. The full
plan and the owner's ten decisions are in the project doc *Vendor product management and approval: audit and architecture
plan*. Built in seven steps; **steps 1 (foundation), 2 (the vendor's product list and CSV export), 3 (the product
form), 4 (the team's review pages) and 5 (CSV import) are in**. Adding and editing several products at once is next.

- **Where things live.** Product data stays in Shopify only. The app keeps the *marketplace status* and the review
  history in its own tables (`MarketplaceProduct`, `ProductSubmission`), plus import jobs (`ProductImportJob`,
  `ProductImportRow`). Migration `20261217100000_vendor_products` only adds.
- **Statuses** (`app/lib/products/rules.ts`): Active, Draft, Unlisted, Requires approval, Disapproved, Archived. Requires
  approval and Disapproved are Draft in Shopify. A vendor can never set Active, Disapproved or Archived; Unlisted needs
  approved content. The team can set any status.
- **What needs review** (`content.server.ts`): everything except the title, price, compare-at price and stock quantity.
  A fingerprint of the reviewed part says whether a product is still what was approved.
- **Shopify calls** (`shopify.server.ts`, Admin API 2026-10): `productSet` for create and edit (variants and media are
  always sent whole, with their ids; collections and metafields are never sent), status, publish to Online Store and
  Point of Sale, delete, and the app's two product fields (`$app:setu.product_id`, `$app:setu.approval_status`).
- **Product index** (`index.server.ts`): one row per Shopify product of a portal vendor, for lists and search. Kept up to
  date by the `products/create`, `products/update` and `products/delete` webhooks (`npm run dev` registers them) and by
  **Vendors → Tools → Read products from the store**. A waiting or disapproved product that someone makes live in Shopify
  admin is flagged "out of step", not followed.
- **The vendor's list** (`/portal/products`, `portal.server.ts`): tabs for every status with counts, search by title,
  SKU or barcode, sort, 25 to a page, the team's reason behind an icon on a disapproved product. Every query is limited
  to the signed-in vendor of this shop; the vendor never comes from the address. A vendor with nothing in the index yet
  has its products read from Shopify once, in the background (logged as `product.vendor_read`).
- **CSV export** (`/portal/products/export`, `csv.ts`): everything, the list in view (`?status=…&q=…`) or the rows ticked
  (`?id=…`). The file uses the column names of Shopify's own product CSV, one row per variant and one more per extra
  picture, then four columns Shopify has no place for: HS code, Country of origin, Marketplace status, Disapproval
  reason. Each product is read from Shopify as the file is written (three at a time) and its Vendor is checked again;
  the file is sent as it is read, and a read that fails ends the download as failed, never as a short file. Text that
  a spreadsheet would run as a formula gets a leading apostrophe. Staff with view access can export; every export is in
  the activity log (`product.export`).
- **The product form** (`/portal/products/new`, `/portal/products/<id>`; `vendor.server.ts`, `form.ts`, `form-ui.tsx`):
  title, description (cleaned on the server with `sanitize-html`, `html.server.ts`), pictures and YouTube/Vimeo links,
  up to three options with an "Order Quantity" tier helper, a row per variant (price, MSRP, SKU, barcode, stock, weight,
  picture; Shopify's "Cost per item" is not asked for and is left as it is), stock/shipping/tax answers, category search, product type, tags, search listing.
  - **Save as draft** or **Save & submit for approval**. On a product that is on sale, a new title, price, MSRP or
    stock goes live at once; any other change is written with Shopify status Draft in the same call and waits as
    Requires approval, with the changed fields recorded against the approved copy.
  - **Status moves** by the vendor: to Draft, to Unlisted (Active with approved content only), submit, withdraw. Never
    to Active. **Delete**: a product never approved is deleted; one that was on sale is archived and hidden.
  - **Server rules**: a product is found by shop, vendor and id together (anyone else's is "not found"); its Vendor in
    Shopify is checked before each write; Vendor, status, channels and collections in a request are ignored; variant and
    picture ids must be the product's own; a save carries the version it started from; the form's token is the new
    product's id, so a save sent twice makes one product; stock is written only where the vendor changed the figure, and
    never for variants the stock connection manages. Staff with view access and the team's view can read only.
  - **Pictures** (`/portal/products/upload`): checked by content (PNG, JPG, WebP, 10 MB), sent to Shopify's staged
    upload storage, and tied to the vendor by a signed ticket; the app keeps no copy.
  - Not in yet: quick actions on list rows and on many rows at once (step 6); the extra fields (Plating, Birthstone)
    come with the category attributes, after the core system.
- **CSV import** (`/portal/products/import`; `import.server.ts`): upload → check in the background → preview → confirm
  → import in the background → summary and error report.
  - A CSV file or an Excel workbook (`.xlsx`, first visible sheet; `xlsx.server.ts` reads the cell values with
    `fflate`, no spreadsheet engine). Both become the same rows of text, so there is one import path. The template
    comes as Excel and as CSV. Older `.xls` files are refused with a way forward.
  - The file is Shopify's product CSV (the panel's own export, or one from Shopify admin; Shopify's current column
    names and its older ones). Up to 5,000 products (products, not variants) and 25 MB in one file; three products
    are checked or imported side by side.
  - Every product goes through the form's save (`saveMyProduct`), first as a check that writes nothing, then for real.
    So the form's checks and the approval rules apply as they are: nothing is imported as Active, the Vendor,
    Published and Cost per item columns are not read, and a product is matched by URL handle among the vendor's own
    products only (or to the product an earlier upload of that handle made).
  - A column not in the file leaves that data alone; an empty cell clears it. Status `draft` saves a draft, anything
    else sends the product for approval. Pictures are https addresses that Shopify fetches; one whose file name is
    already on the product counts as the same picture.
  - The preview names each problem by row and column. Invalid products are left out; the error report is those rows
    with an Error column, ready to fix and upload again.
  - The job's rows are in the database, so it carries on after a restart when the vendor opens the page; it stops if
    the uploader loses edit access. One import at a time per vendor.
  - Migration `20261218100000_product_import_progress` (additive: three columns on `ProductImportJob`).
- **The team's pages** (admin app → **Products**; `team.server.ts`, `app.products.tsx`, `app.products_.$id.tsx`):
  - Tabs: Requires approval (longest wait first), Disapproved, Problems, Deleted by vendor, and **Find any product**
    (every vendor, any status). Tick products to approve, disapprove with one reason, or set a status together.
  - The review page reads the product from Shopify again and shows it whole, what changed since the approved version,
    and the review history. Actions: approve, disapprove (reason optional, common reasons offered), set any status,
    restore the last approved version, and for a product the vendor deleted, restore or delete for good.
  - **Approval** sets Shopify status Active, publishes to Online Store and Point of Sale, reads the product back, and
    only then records Active with the approver, the time and the approved copy. If a step fails the product is put back
    to Draft in Shopify, stays Requires approval here, and is listed under Problems. The product's Vendor in Shopify
    must be the owning vendor's.
  - Mails (switchable on the Mail page): "Products waiting for approval" to the team (one mail an hour at most, for
    everything waiting), "Product approved" and "Product not approved" (with the reason) to the vendor's owners and the
    person who sent it.
  - **Settings → Products** holds the list of product types vendors choose from. The Dashboard lists products that
    need approval or are out of step.
- **Check on the dev store:** **Vendors → Tools → Check product writing** creates one Draft product named "Setu Store
  write check", tries every step (save, same id twice, rejected save, edit, approve, back to Draft) and deletes it. It
  is refused on the live store.

## Recommendations

Personalised rows of products on the storefront. Built as the separate app "Setu Store Discovery" and moved in here in December 2026, so that one server, one database and one address serve everything. Research and design: https://claude.ai/artifact/4qqbiXJMa5dpaAvVegbeKN

Code: `app/lib/discovery/`.

| Part | Where | What it does |
| --- | --- | --- |
| Web pixel | `extensions/setu-recommendations-pixel/` | Runs only for visitors who allow analytics and preferences. Creates the visitor and visit ids and sends Shopify's standard events and our own to the app |
| Tracking script | `extensions/setu-vendor-details/blocks/recommendation-tracking.liquid`, `assets/setu-tracking.js` | App embed. Tells the pixel what it cannot see: filters, typed searches, variants, clicks on products. Has a visitor who withdraws consent erased |
| The rows | `extensions/setu-vendor-details/blocks/recommendations.liquid`, `assets/setu-recs.js`, `assets/setu-recs.css`, `snippets/setu-rec-card.liquid`, `reco/cards.server.ts` | App block for the theme editor. Prices, pictures and availability are filled in by Shopify when the page is shown |
| Receiving events | `app/routes/api.events.tsx`, `ingest/` | Checks, de-duplicates and stores what the web pixel sends; drops bots. Public by nature, so everything is validated and rate-limited, and the answer is always an empty 204 |
| Catalogue copy | `catalogue/sync.server.ts`, `catalogue/normalise.ts` | Every product of the store with a cleaned-up category, type, material, stone, style and price band (`CatalogueProduct`). Read-only towards Shopify |
| Interest profile | `reco/profile.ts` | A visitor's events as scores. They halve every 7 days; the visit in progress counts double |
| Ranking | `reco/rank.ts`, `reco/config.ts` | Builds the lists. Every weight and limit is in `config.ts` |
| Recommendations API | `app/routes/proxy.recs.tsx`, `reco/recommend.server.ts` | `/apps/setu-seller/recs`: product ids in display order, or the product cards themselves |
| Log | `reco/log.server.ts` | What was recommended, seen and clicked |
| Privacy | `privacy.server.ts`, `app/routes/proxy.visitor.tsx`, `webhooks.compliance.tsx`, `jobs.retention.tsx` | Erases a visitor who withdraws consent, a customer or the store on Shopify's request, and old data. A review an erased customer wrote keeps its stars and words but no longer says who wrote it |
| The team's settings | `reco/first-visit.server.ts` | Heading and hand-picked products for first-time visitors, heading for logged-in customers |

**How it joins the rest of the app**

- **One product webhook, one queue** (`app/lib/products/queue.server.ts`) keep both the vendors' index (`MarketplaceProduct`) and the catalogue copy (`CatalogueProduct`) current. If one fails, only that one is tried again.
- The catalogue is held in memory and read again every five minutes, or a minute after a product changed at the earliest, so a large import does not make the server read the whole catalogue over and over.
- A product that is not on sale in Shopify (Draft while it waits for approval, sold out, unpublished) is never recommended.
- **Sellers never see any of it.** The pages are in Shopify admin only and nothing under `/portal` reads these tables.
- **Two scheduled jobs** besides the inventory reconcile, with the same secret (`Authorization: Bearer <SYNC_JOB_SECRET>`): `POST /jobs/catalogue` nightly (re-reads the catalogue, repairs what a missed webhook left behind) and `POST /jobs/retention` daily (events older than 90 days, visitors not seen for 12 months).

**Switching it on in a store**

1. Open the app once and accept its permissions (`write_pixels` and `read_customer_events` are for the tracking pixel).
2. *Recommendations → Catalogue → Sync the whole catalogue now.*
3. *Recommendations → Tracking*: opening it switches the pixel on and points it at this server. With `npm run dev` the address changes at every start, so open it once after each restart.
4. Theme editor: under *App embeds* switch on **Recommendation tracking**; on the pages that should show a row, *Add block → Apps →* **Recommendations**.
5. Set the headings and hand-picked products under *First-time visitors* and *Logged-in customers*.

If the old app "Setu Store Discovery" is still installed, take its blocks and its app embed out of the theme and uninstall it: with both embeds on, the older script answers first and a visitor who withdraws consent is erased only there.

**The rows**

- *What to show* is automatic by default: Recommended for you on the home page, Similar products on product pages, Popular on collections, Goes well with this in the cart. Any list can be chosen instead, *Ordered or added to the cart before* included.
- *Lines*: 1 is one line that scrolls sideways (up to 12 products); 2 to 4 is that many lines of four products (a phone shows two in a line).
- *Fallback collection* (optional): its products are shown at once and stay if the app does not answer within 4 seconds. Without one the row hides in that case. The page never waits for the app.
- Several rows on a page never repeat a product. A row further down loads when the visitor scrolls near it.
- An app can have only one theme extension, so these blocks live in the *Vendor details* one. Shopify allows 100 KB of Liquid and 30 blocks in it; `tests/discovery/storefront-files.test.ts` watches both.
- The rows ask for their list with `list=`, never `sections=`: Shopify reads `sections` itself on storefront addresses and would answer in the app's place.

**The rules** (tested on ten scripted buyer journeys, `tests/discovery/journeys.test.ts`)

- **No limit per seller** (owner's decision, 15 Dec 2026): the best products are shown, whoever sells them. The earlier spreading rules are still in the code behind `SELLER_SPREAD` in `config.ts`.
- Personal picks take `n / (n + 5)` of a list, `n` being what is known about the visitor (a product view is 1 point, a search 2, an add to cart 4, an order 8). The rest is popular and new products.
- At least 2 of every 10 places go to categories the visitor has not touched, and no single type, material, stone or style fills more than 60% of a personalised list.
- Never shown: what is in the cart, was bought, was taken out of the cart in the last week, or was seen three times in a week without a click. The row *Ordered or added to the cart before* is the exception: it exists to show the first two.
- A visitor with fewer than three interactions gets the team's hand-picked products first, then the most popular and newest.
- A visitor who has not accepted tracking gets the general lists, and no visitor id is sent for them.
- No names, email addresses or IP addresses are stored. Search text that looks like an email address or a phone number is thrown away. A logged-in customer's first name in a heading is filled in by Shopify; the app never receives it.

## Running it on a server

`npm run build`, then `npx prisma migrate deploy` and `npm start`; the `Dockerfile` does all three. `npm start` runs `server.mjs`, not React Router's own server, because the internet reaches it (`server/app.mjs`):

- **Size limits on what is sent:** 1 MB on public pages, 8 MB on webhooks, 27 MB on the upload pages of signed-in people. Without them one large request fills the server's memory.
- **https:** the host's proxy must send `X-Forwarded-Proto` (Fly.io, Render, Railway and Caddy do). Without it every form is refused with "Bad Request", because the page's address and the server's differ.
- **The log** leaves out everything after `?`, where one-time links carry their code.
- **Stopping:** on SIGTERM the server finishes requests and queued orders, up to 20 seconds. Give the host's stop time at least 25 seconds (Fly.io: `kill_timeout`).
- **`CLIENT_IP_HEADER`:** set it to the header the host fills in with the visitor's address (Fly.io: `fly-client-ip`). Check it after the first deployment: two people on different networks must show different addresses in the sign-in records, or one person's wrong passwords count against everyone.
- **Health check:** `/healthz` (never touches the database).

- **Memory: 2 GB.** Everyday use takes 200 to 350 MB. The largest product import takes about 200 MB more, in a process of its own.

### What an import may not do to the rest

Product imports are the one heavy thing sellers can start. They are kept apart from everything else (`app/lib/products/import-queue.server.ts`):

- The upload is written to the database in pieces of a megabyte while it arrives (`app/lib/files/multipart.server.ts`); the web server never holds the file.
- The file is read by a **program of its own** (`import-reader.ts`, built into `build/import-reader/` by `npm run build`), piece by piece, with its own memory limit (`IMPORT_READER_MB`, 384 by default), two database connections and a lower priority. If a file brings it down, that import says so and nothing else notices.
- **One file is read at a time**, the oldest first; the others wait their turn.
- Checking and importing go on in the web server, but mostly wait for Shopify: three products at a time over *all* imports together, on three database connections of their own.
- Imports **leave half of Shopify's request allowance free** (`productAdmin(shop, { givesWay: true })`), so orders, stock changes and pages are never refused because of one.
- An import that was under way when the server stopped **carries on by itself** within a minute of the next start. Each job is held by one running copy of the app at a time (`leaseOwner`, `leaseUntil`), so two copies side by side during an update never do the same work twice.

### When it gets busy

One process does everything, so what can wait must not stand in front of what can't:

- **Visitors take turns** (`server/app.mjs`): six recommendation rows and three batches of visitor events are worked on at a time, the others wait outside. A row that would come too late is answered with "nothing": the page then keeps the block's fallback collection (chosen in the theme editor), or hides the row if there is none. Orders, stock, mails and the sellers' pages never wait behind visitors.
- **Shopify's "Throttled" is not a failure.** Everything the app asks for by itself goes through `shopAdmin(shop)` (`app/lib/shopify-admin.server.ts`), which waits until there is room again and asks once more.
- **Orders** are read three at a time, one order never twice at once. An order whose webhook was answered just before the server died is found right after the next start.
- **The full stock check never undoes a live change.** Reading two large catalogues takes a while; an item whose stock changed in the meantime is left to the live update.

Notices from the vendors' stores (stock sync) are answered at once and worked on afterwards (`app/lib/sync/notices.server.ts`); what was not done when the server stopped is done after the next start.

What runs by itself inside the server, so it must never sleep and there must be exactly one of it: the mail queue (every minute), the daily mails and the clearing of old records (sign-in tries after 90 days; ended sessions, used links and delivery ids after 30), the order catch-up (10 seconds and 3 minutes after a start, then every 15 minutes: re-reads orders whose webhook was missed), and unfinished imports and stock notices (5 seconds after a start; imports again every minute).

Shopify shows an app only the orders of the last 60 days unless it also has `read_all_orders`. Orders older than that stay in the sellers' records and are never removed by *Resync all orders*.

## Tests

```bash
# needs a throwaway Postgres database
export TEST_DATABASE_URL=postgresql://USER:PASSWORD@localhost:5432/setu_vendor_portal_test
DATABASE_URL=$TEST_DATABASE_URL DIRECT_URL=$TEST_DATABASE_URL npx prisma migrate deploy
npm test
```

CI (`.github/workflows/ci.yml`) runs type check, lint, tests against a temporary Postgres, and build on every push.

## Money rules (Stage 1)

- **Gross** = line total after discounts, before refunds. Cancelled orders add nothing.
- **Net** = gross − refunded line amounts.
- Shipping, taxes and order-level adjustments are not yet split by vendor; commission rules arrive in Stage 5.

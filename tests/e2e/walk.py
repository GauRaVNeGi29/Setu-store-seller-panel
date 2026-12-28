"""Browser walk-through of the Setu Store vendor portal against a local copy.

Run (from the repo root, with a throwaway database):
  DATABASE_URL=postgresql://…/vp_e2e DIRECT_URL=postgresql://…/vp_e2e npx prisma migrate deploy
  E2E_DATABASE_URL=… npx tsx tests/e2e/helper.mts seed
  npm run build && NODE_ENV=development DATABASE_URL=$E2E_DATABASE_URL PORTAL_SHOP=seller-panel-dev.myshopify.com \
    ALLOWED_SHOPS=seller-panel-dev.myshopify.com PORTAL_DEV_SHOW_EMAILS=true SHOPIFY_API_KEY=x SHOPIFY_API_SECRET=y \
    SHOPIFY_APP_URL=http://localhost:3999 SCOPES=read_orders PORT=3999 node server.mjs
  python3 tests/e2e/walk.py        (needs: pip install playwright; optional E2E_CHROME=/path/to/chrome)
Never point it at the Neon dev database or production: "seed" wipes the vendor tables.

Every check is recorded as PASS/FAIL; browser console errors and failed
requests (other than expected 404s) are collected per page.
"""
import asyncio, json, os, re, subprocess, sys
from playwright.async_api import async_playwright

B = "http://localhost:3999"
REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
_E2E_DB = os.environ.get("E2E_DATABASE_URL", "postgresql://postgres:ci@localhost:5432/vp_e2e")
ENV = {**os.environ, "DATABASE_URL": _E2E_DB, "DIRECT_URL": _E2E_DB}
PDF = b"%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n"
SVG = b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'


def png(w, h, rgb):
    import struct, zlib
    raw = b"".join(b"\x00" + bytes(rgb) * w for _ in range(h))
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


PNG_LOGO = png(64, 64, (63, 107, 78))
PNG_BANNER = png(320, 100, (183, 121, 31))
CONT = "fieldset.vp-step:not([hidden]) button:has-text('Continue')"
PW, PW2 = "Demo-password-2026", "Brand-new-password-77"
SHOTS = os.path.join(REPO, ".cache", "e2e-shots")
os.makedirs(SHOTS, exist_ok=True)
results, console_errors = [], []


def check(area, what, ok, detail=""):
    results.append((area, what, bool(ok), detail))
    print(("PASS " if ok else "FAIL ") + f"[{area}] {what}" + (f" — {detail}" if detail and not ok else ""), flush=True)


def admin(*args):
    out = subprocess.run(["npx", "tsx", "tests/e2e/helper.mts", *args], cwd=REPO, env=ENV, capture_output=True, text=True)
    return json.loads(out.stdout.strip().splitlines()[-1]) if out.stdout.strip() else None


INFLIGHT = {}


async def settle(page, quiet_ms=700, limit_ms=15000):
    """Wait until the page has had no requests in flight for quiet_ms (client-side navigations included)."""
    waited, quiet = 0, 0
    while waited < limit_ms:
        await page.wait_for_timeout(100); waited += 100
        quiet = quiet + 100 if INFLIGHT.get(id(page), 0) <= 0 else 0
        if quiet >= quiet_ms:
            return


def watch(page, label):
    INFLIGHT[id(page)] = 0
    page.on("request", lambda r: INFLIGHT.__setitem__(id(page), INFLIGHT[id(page)] + 1))
    page.on("requestfinished", lambda r: INFLIGHT.__setitem__(id(page), INFLIGHT[id(page)] - 1))
    page.on("requestfailed", lambda r: INFLIGHT.__setitem__(id(page), INFLIGHT[id(page)] - 1))
    page.on("console", lambda m: m.type == "error" and console_errors.append((label, m.text[:200])))
    page.on("pageerror", lambda e: console_errors.append((label, "pageerror: " + str(e)[:200])))


HYDRATED = "() => !!(window.__reactRouterDataRouter && window.__reactRouterDataRouter.state.initialized)"
IDLE = "() => { const r = window.__reactRouterDataRouter; return !r || (r.state.navigation.state === 'idle' && r.state.revalidation === 'idle' && [...r.state.fetchers.values()].every(f => f.state === 'idle')); }"


async def ready(p):
    """Page loaded and (when JavaScript is on) React Router has taken over the page."""
    await p.wait_for_load_state("networkidle")
    try:
        if await p.evaluate("() => typeof window.__reactRouterContext !== 'undefined'"):
            await p.wait_for_function(HYDRATED, timeout=10000)
            await p.wait_for_timeout(100)
    except Exception:
        pass  # JavaScript disabled


async def go(p, path):
    r = await p.goto(B + path)
    await ready(p)
    return r


async def login(p, email, pw=PW):
    await go(p, "/portal/login")
    await p.fill("#email", email)
    await p.fill("#password", pw)
    await submit(p, "button[type=submit]")
    try:
        await p.wait_for_url(lambda u: "/portal/login" not in u, timeout=6000)
        await ready(p); await settle(p)
    except Exception:
        err = p.locator(".vp-msg--error")
        print(f"   (sign-in as {email} stayed on login: {await err.inner_text() if await err.count() else 'no message'})", flush=True)


async def submit(page, target):
    """Click a submit button and wait for the form's POST to finish and the page to settle."""
    loc = page.locator(target) if isinstance(target, str) else target
    async with page.expect_response(lambda r: r.request.method == "POST" and r.url.startswith(B), timeout=20000):
        await loc.click()
    await ready(page)
    try:
        await page.wait_for_function(IDLE, timeout=15000)
    except Exception:
        pass
    await settle(page)


async def text(p):
    return await p.inner_text("body")


async def dev_link(p):
    a = p.locator(".vp-msg--dev a")
    return await a.get_attribute("href") if await a.count() else None


async def main():
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(**({"executable_path": os.environ["E2E_CHROME"]} if os.environ.get("E2E_CHROME") else {}), args=["--no-sandbox"])
        desk = dict(viewport={"width": 1366, "height": 900})
        mob = dict(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True)

        # ------------------------------------------------------------ front page
        c = await browser.new_context(**desk); p = await c.new_page(); watch(p, "front")
        await go(p, "/")
        check("Front page", "shows Vendor sign-in button that opens /portal/login", await p.locator("a[href='/portal/login']").count() == 1)
        await go(p, "/portal")
        check("Sign-in", "signed-out visitor to /portal is sent to sign-in", p.url.endswith("/portal/login"))
        await c.close()

        # ------------------------------------------------------------ sign-up of a new seller (pending)
        c = await browser.new_context(**desk); p = await c.new_page(); watch(p, "signup-new")
        await go(p, "/portal/signup")
        ids = await p.eval_on_selector_all("form input:not([type=hidden])", "els => els.map(e => e.id)")
        check("Sign-up", "asks for seller name, brand name, email, phone and password", ids == ["name", "brandName", "email", "phone", "password"], str(ids))
        labels = await p.eval_on_selector_all("form label[for]", "els => els.map(e => e.textContent.trim())")
        check("Sign-up", "the two names are labelled Seller name and Brand name", any(l.startswith("Seller name") for l in labels) and any(l.startswith("Brand name") for l in labels), str(labels))
        await submit(p, "button:has-text('Create account')")
        errs = await p.locator("[aria-invalid='true']").count()
        check("Sign-up", "sending it empty flags all five fields", errs == 5 and p.url.endswith("/portal/signup"), f"{errs} flagged")
        await p.fill("#name", "Meera Joshi"); await p.fill("#brandName", "New Brand Studio"); await p.fill("#email", "meera@newbrand.example"); await p.fill("#phone", "+91 99887 76655")
        await p.fill("#password", PW)
        await p.click("button:has-text('Show')")
        check("Sign-up", "Show reveals the password while typing", await p.get_attribute("#password", "type") == "text")
        await submit(p, "button:has-text('Create account')")
        check("Sign-up", "a new seller lands on the 'under review' page", p.url.endswith("/portal/pending") and "reviewing your account" in await text(p), p.url)
        mu = admin("user", "meera@newbrand.example")
        check("Sign-up", "the seller name and the brand name are kept apart for the team", mu.get("name") == "Meera Joshi" and mu.get("brandName") == "New Brand Studio", str(mu))
        for path in ["/portal", "/portal/ship", "/portal/profile", "/portal/team", "/portal/orders/19043720134765"]:
            await go(p, path)
            if not p.url.endswith("/portal/pending"):
                check("Sign-up", f"applicant under review can't open {path}", False, p.url); break
        else:
            check("Sign-up", "applicant under review is kept away from every order and brand page", True)
        await go(p, "/portal/signup")
        check("Sign-up", "a signed-in applicant visiting sign-up goes to the review page", p.url.endswith("/portal/pending"))
        await c.close()

        # duplicate email + no-JS sign-up
        c = await browser.new_context(**desk, java_script_enabled=False); p = await c.new_page()
        await go(p, "/portal/signup")
        for k, v in {"name": "Dup", "brandName": "Dup Brand", "email": "MEERA@newbrand.example", "phone": "+91 99887 76655", "password": PW}.items():
            await p.fill(f"#{k}", v)
        await submit(p, "button[type=submit]:has-text('Create account')")
        check("Sign-up", "without JavaScript the form still works; an email already in use (any capitals) is refused", "already exists" in await text(p))
        await go(p, "/portal/login")
        check("Sign-in", "sign-in page asks only for email and password", await p.eval_on_selector_all("form input:not([type=hidden])", "els => els.map(e => e.id)") == ["email", "password"])
        await p.fill("#email", "meera@newbrand.example"); await p.fill("#password", PW)
        await submit(p, "button[type=submit]")
        check("Sign-in", "signing in works before/without JavaScript (slow phones)", p.url.endswith("/portal/pending"), p.url)
        r = await go(p, "/portal/login")
        check("Security", "portal pages can't be framed, aren't cached, send no referrer to other sites",
              r.headers.get("x-frame-options") == "DENY" and "no-store" in r.headers.get("cache-control", "") and r.headers.get("referrer-policy") == "same-origin")
        await c.close()

        # ------------------------------------------------------------ invited owner: only the mailed link lets them in
        c = await browser.new_context(**desk); owner = await c.new_page(); watch(owner, "owner")
        await go(owner, "/portal/signup")
        await owner.fill("#name", "Harpreet Singh"); await owner.fill("#brandName", "Urban Store"); await owner.fill("#email", "owner@urban.example"); await owner.fill("#phone", "+91 98140 12345")
        await owner.fill("#password", PW)
        await submit(owner, "button:has-text('Create account')")
        body = await text(owner)
        check("Sign-up", "typing an invited email signs nobody in: a link goes to that address", "Check your email" in body and "owner@urban.example" in body and not await c.cookies(), owner.url)
        check("Sign-up", "and the invited account is untouched", (admin("user", "owner@urban.example") or {}).get("status") == "invited")
        await owner.screenshot(path=f"{SHOTS}/signup-invited.png")
        invite = await dev_link(owner)
        await go(owner, "/portal/orders")
        check("Sign-up", "without the link the orders stay closed", owner.url.endswith("/portal/login"), owner.url)
        await owner.goto(invite); await ready(owner)
        check("Sign-up", "the link asks for a password for that email", "choose your password" in await text(owner) and "owner@urban.example" in await text(owner))
        await owner.fill("#password", PW); await owner.fill("#confirm", PW); await submit(owner, "button:has-text('Set password')")
        await login(owner, "owner@urban.example")
        check("Sign-up", "then signing in opens their orders", owner.url.endswith("/portal"), owner.url)
        await go(owner, "/portal/profile?edit=seller"); await owner.wait_for_selector("#phone")
        await owner.fill("#name", "Harpreet Singh"); await owner.fill("#phone", "+91 98140 12345"); await submit(owner, "button:has-text('Save')")
        await go(owner, "/portal")
        cookies = {x["name"]: x for x in await c.cookies()}
        ck = cookies.get("__Host-vp_session", {})
        check("Security", "session cookie is HttpOnly, Secure, SameSite=Lax", ck.get("httpOnly") and ck.get("secure") and ck.get("sameSite") == "Lax", str(ck)[:120])

        # ------------------------------------------------------------ dashboard
        body = await text(owner)
        check("Dashboard", "is the home page after sign-in, with a greeting", owner.url.endswith("/portal") and "Harpreet" in await owner.inner_text("h1"))
        check("Dashboard", "Dashboard is first in the menu", (await owner.locator("nav.vp-nav a").first.inner_text()).strip() == "Dashboard")
        check("Dashboard", "To ship card: 33 units across 3 orders, oldest first", "33 units waiting across 3 orders" in body)
        check("Dashboard", "never shows Ashnur's products", not re.search(r"Candle|Cutout", body))
        await owner.click(".vp-dash-range a:has-text('All time')"); await owner.wait_for_url("**range=all"); await settle(owner)
        body = await text(owner)
        check("Dashboard", "All time: sales ₹3,475.00, 4 orders, 51 units, ₹75.00 refunded",
              all(x in body for x in ["₹3,475.00", "₹868.75", "₹75.00"]) and await owner.locator(".vp-tile-value").first.inner_text() == "4")
        check("Dashboard", "top product is the Golden Armlet (₹800.00)", (await owner.locator(".vp-ranked li").first.inner_text()).startswith("Elegant Spiral Golden Armlet"))
        check("Dashboard", "orders by status: 1 shipped, 3 to ship, 1 cancelled",
              [await x.inner_text() for x in await owner.locator(".vp-segbar-part").all()] == ["1", "3", "1"])
        bar = owner.locator(".vp-chart-hit[aria-label*='Nov 2026: ₹3,475.00']")
        await owner.mouse.move(5, 5)  # keep the pointer off the chart, so the tooltip follows keyboard focus
        await bar.focus()
        try:
            await owner.wait_for_selector(".vp-tip", timeout=3000)
        except Exception:
            pass
        tip = owner.locator(".vp-tip")
        tip_n = await tip.count(); tip_t = await tip.inner_text() if tip_n else ""
        dbg = await owner.evaluate("() => [document.activeElement && document.activeElement.getAttribute('aria-label'), location.search, document.querySelectorAll('.vp-chart-hit').length]")
        check("Dashboard", "sales chart: focusing the November bar shows ₹3,475.00", tip_n == 1 and "₹3,475.00" in tip_t, f"{tip_n} {tip_t!r} {dbg} matches={await bar.count()}")
        await owner.click(".vp-tableview summary")
        check("Dashboard", "sales chart has a table view with every value", "₹3,475.00" in await owner.inner_text(".vp-tableview table"))
        await owner.click(".vp-dash-range a:has-text('Last 7 days')"); await owner.wait_for_url("**range=7"); await settle(owner)
        check("Dashboard", "Last 7 days shows 7 daily bars", await owner.locator(".vp-chart-hit").count() == 7)
        await owner.screenshot(path=f"{SHOTS}/dashboard.png", full_page=True)

        # ------------------------------------------------------------ earnings
        await go(owner, "/portal/earnings")
        check("Earnings", "before a rate is set, the seller is told it isn't set yet", "hasn't been set yet" in await text(owner))
        admin("commission", "Urban Store", "15")
        await go(owner, "/portal/earnings?range=all")
        body = await text(owner)
        check("Earnings", "shows the 15% rate and, for all time, ₹3,475.00 − ₹521.25 = ₹2,953.75",
              "Setu Store takes 15%" in body and all(x in body for x in ["₹3,475.00", "₹521.25", "₹2,953.75"]))
        row_text = await owner.locator("table.vp-table--orders tbody tr", has_text="#1002").inner_text()
        check("Earnings", "per order: #1002 ₹1,025.00 at 15% = ₹153.75 commission, ₹871.25 earned",
              all(x in row_text for x in ["₹1,025.00", "15%", "₹153.75", "₹871.25"]))
        admin("commission", "Urban Store", "20")
        await go(owner, "/portal/earnings?range=all")
        body = await text(owner)
        check("Earnings", "after a change to 20%, the rate shows 20% but earlier orders keep 15%",
              "Setu Store takes 20%" in body and "₹521.25" in body and "15% on orders placed before" in body)
        await go(owner, "/portal?range=all")
        card = await owner.inner_text(".vp-earncard")
        check("Earnings", "the dashboard shows the earnings summary", all(x in card for x in ["₹521.25", "₹2,953.75", "20%"]))

        # ------------------------------------------------------------ reviews
        await go(owner, "/portal/reviews")
        check("Reviews", "the sidebar has a Reviews link, and the page says there are none yet",
              await owner.locator("nav a[href='/portal/reviews']").count() >= 1 and "No reviews yet" in await text(owner))
        await go(owner, "/portal")
        check("Reviews", "the dashboard says 'None yet' and links to Reviews", await owner.locator("a[href='/portal/reviews']", has_text="None yet").count() == 1)
        r = admin("review", "Urban Store", "501", "19043720134765", "5", "Too early", "Asha")
        check("Reviews", "a buyer whose order hasn't shipped can't leave a review", r and r["ok"] is False and "shipped" in r["error"])
        for buyer, stars, words, who in [("501", "5", "Lovely finish, well packed.", "Meera"), ("502", "4", "Good quality. Delivery took a while.", ""), ("503", "2", "Call me on 99999 00000 for cheaper rings", "Spam")]:
            r = admin("review", "Urban Store", buyer, "19043720364141", stars, words, who)
            check("Reviews", f"a buyer of shipped order #1004 can leave {stars} stars", r and r["ok"] is True, str(r))
        await go(owner, "/portal/reviews")
        body = await text(owner)
        check("Reviews", "rating is 3.7 out of 5 from 3 reviews (5 + 4 + 2)", "3.7" in body and "From 3 reviews" in body, body[:300])
        check("Reviews", "each review shows stars, the comment, the buyer's chosen name or 'Verified buyer', and the order",
              all(x in body for x in ["Lovely finish, well packed.", "Meera", "Verified buyer", "Order #1004"])
              and await owner.locator(".vp-review [aria-label='5 out of 5 stars']").count() == 1)
        check("Reviews", "the star breakdown is read out as a table: 5 stars 1, 4 stars 1, 2 stars 1",
              [(await row.inner_text()).split() for row in await owner.locator(".vp-rating-bars tr").all()] == [["5", "stars", "1"], ["4", "stars", "1"], ["3", "stars", "0"], ["2", "stars", "1"], ["1", "star", "0"]])
        check("Reviews", "nothing on the page lets the seller change or remove a review", await owner.locator("main form, main button").count() == 0)
        admin("hide-review", "Urban Store", "503", "Advertising, not a review")
        await go(owner, "/portal/reviews")
        body = await text(owner)
        check("Reviews", "a review hidden by the team is marked with the reason and leaves the rating: 4.5 from 2 reviews",
              all(x in body for x in ["Hidden by Setu Store", "Reason: Advertising, not a review", "4.5", "From 2 reviews", "1 hidden by Setu Store"]), body[:400])
        await owner.screenshot(path=f"{SHOTS}/reviews.png", full_page=True)
        await owner.locator(".vp-review a", has_text="Order #1004").first.click()
        await owner.wait_for_url("**/portal/orders/19043720364141"); await ready(owner)
        check("Reviews", "the order link opens that order", "#1004" in await text(owner))
        await go(owner, "/portal")
        check("Reviews", "the dashboard shows 4.5 from 2 reviews", "4.5 from 2 reviews" in (await owner.locator("a.vp-ratingline").inner_text()))

        # ------------------------------------------------------------ orders
        await go(owner, "/portal/orders")
        body = await text(owner)
        check("My orders", "lists Urban Store's 5 orders at /portal/orders", all(f"#100{i}" in body for i in range(1, 6)))
        check("My orders", "never shows Ashnur products", not re.search(r"Candle|Cutout", body))
        await owner.click(".vp-seg a:has-text('To ship')"); await owner.wait_for_timeout(1200)
        check("My orders", "'To ship' filter opens and keeps only open orders", "#1005" not in await owner.inner_text("main"), owner.url)
        await go(owner, "/portal/orders/19043720298605")
        body = await text(owner)
        check("Order detail", "#1003 (two brands) shows only Urban Store's lines", "#1003" in body and "Candle" not in body)
        r = await go(owner, "/portal/orders/99999999")
        check("Order detail", "an order that doesn't exist answers 'not found' (404)", r.status == 404)
        r = await go(owner, "/portal/orders/abc' OR 1=1")
        check("Order detail", "a tampered order address answers 'not found' (404)", r.status == 404)

        # ------------------------------------------------------------ what to ship
        await go(owner, "/portal/ship")
        body = await text(owner)
        check("What to ship", "pick list shows units to ship for Urban Store only", "33" in body and "Candle" not in body)
        boxes = owner.locator("input[type=checkbox]")
        if await boxes.count():
            await boxes.first.check()
            check("What to ship", "ticking an item as packed works", await boxes.first.is_checked())
        check("What to ship", "has a Print pick list button", await owner.locator("button:has-text('Print pick list')").count() == 1)

        # ------------------------------------------------------------ orders page reminder
        await go(owner, "/portal")
        check("My brand", "orders page reminds a new vendor to complete their profile",
              "Complete your profile" in await text(owner) and "company name, business address, minimum order value and processing time" in await text(owner))

        # ------------------------------------------------------------ my brand: three sections
        await go(owner, "/portal/profile")
        heads = await owner.eval_on_selector_all("section.vp-panel h2", "els => els.map(e => e.textContent)")
        check("My brand", "has Seller details, Business details and Brand details", heads == ["Seller details", "Business details", "Brand details"], str(heads))
        body = await text(owner)
        check("My brand", "required details not yet added are marked", body.count("Required – not added yet") == 4)

        # seller details
        await owner.click("a[href$='?edit=seller']"); await owner.wait_for_url("**edit=seller"); await owner.wait_for_selector("#phone")
        check("Seller details", "email is shown but can't be edited", await owner.locator("input#email").count() == 0 and "can't be changed" in await text(owner))
        await owner.fill("#phone", "12"); await submit(owner, "button:has-text('Save')")
        check("Seller details", "a bad phone number is refused", "at least 8 digits" in await text(owner))
        await owner.fill("#phone", "+91 98140 00000"); await owner.fill("#name", "Harpreet S."); await submit(owner, "button:has-text('Save')")
        body = await text(owner)
        check("Seller details", "name and phone save at once", "Your details are saved." in body and "Harpreet S." in body and "+91 98140 00000" in body)
        check("Seller details", "password row links to Change password", await owner.locator("a[href='/portal/forgot']").count() == 1)

        # brand details with logo + banner
        await owner.click("a[href$='?edit=brand']"); await owner.wait_for_url("**edit=brand"); await owner.wait_for_selector("#minimumOrderValue")
        # A picture of the form with a processing time and two brand values, then back to empty.
        await owner.fill("#processingDaysMin", "10"); await owner.fill("#processingDaysMax", "15"); await owner.fill("#brandValues", "Women owned, Organic")
        await owner.locator("#s3").scroll_into_view_if_needed(); await owner.locator("section[aria-labelledby=s3]").screenshot(path=f"{SHOTS}/brand-form.png")
        await owner.fill("#processingDaysMin", ""); await owner.fill("#processingDaysMax", ""); await owner.fill("#brandValues", "")
        await owner.fill("#minimumOrderValue", ""); await owner.click("button:has-text('Save brand details')")
        check("Brand details", "minimum order value is required (stopped before sending)", await owner.evaluate("!document.querySelector('#minimumOrderValue').checkValidity()"))
        await owner.fill("#minimumOrderValue", "1500"); await owner.click("button:has-text('Save brand details')")
        check("Brand details", "processing time is required (stopped before sending)", await owner.evaluate("!document.querySelector('#processingDaysMin').checkValidity() && !document.querySelector('#processingDaysMax').checkValidity()"))
        await owner.fill("#processingDaysMin", "15"); await owner.fill("#processingDaysMax", "10")
        await submit(owner, "button:has-text('Save brand details')")
        check("Brand details", "a processing time that runs backwards is refused, and what was typed is kept",
              "can't be smaller than the first" in await text(owner) and await owner.input_value("#processingDaysMin") == "15" and await owner.input_value("#minimumOrderValue") == "1500")
        await owner.fill("#processingDaysMin", "10"); await owner.fill("#processingDaysMax", "15")
        await owner.set_input_files("#logoFile", files=[{"name": "logo.svg", "mimeType": "image/svg+xml", "buffer": SVG}])
        await owner.fill("#minimumOrderValue", "1500")
        await submit(owner, "button:has-text('Save brand details')")
        check("Brand details", "an SVG logo is refused with a clear message", "PNG, JPG or WebP" in await text(owner))
        pressed = "els => els.filter(e => e.getAttribute('aria-pressed') === 'true').map(e => e.textContent.trim())"
        await owner.click(".vp-tag:has-text('Women owned')"); await owner.click(".vp-tag:has-text('Organic')")
        check("Brand values", "tapping a choice adds it to the box and marks it chosen",
              await owner.input_value("#brandValues") == "Women owned, Organic" and await owner.eval_on_selector_all(".vp-tag", pressed) == ["Women owned", "Organic"] and "2 of 5 chosen" in await text(owner))
        await owner.click(".vp-tag:has-text('Organic')")
        check("Brand values", "tapping it again takes it out", await owner.input_value("#brandValues") == "Women owned")
        await owner.fill("#brandValues", "Women owned, handmade, One, Two, Three")
        check("Brand values", "typed tags count too; at five, the other choices can't be added",
              "5 of 5 chosen" in await text(owner) and await owner.eval_on_selector_all(".vp-tag", pressed) == ["Women owned", "Handmade"] and await owner.locator(".vp-tag:has-text('Organic')").is_disabled() and await owner.locator(".vp-tag:has-text('Handmade')").is_enabled())
        await owner.fill("#brandValues", "Women owned, handmade, One, Two, Three, Four")
        await submit(owner, "button:has-text('Save brand details')")
        check("Brand values", "a sixth tag is refused with a clear message, and what was typed is kept",
              "Choose up to 5. You have 6." in await text(owner) and await owner.input_value("#brandValues") == "Women owned, handmade, One, Two, Three, Four" and await owner.locator("#brandValues").get_attribute("aria-invalid") == "true")
        await owner.fill("#brandValues", "Women owned, Hand-finished, Made in India")
        await owner.fill("#shortDescription", "Sunglasses and watches since 2017.")
        await owner.fill("#description", "Urban Store designs sunglasses, watches and statement jewellery in Ludhiana.")
        await owner.fill("#minimumOrderValue", "1500")
        await owner.set_input_files("#logoFile", files=[{"name": "logo.png", "mimeType": "image/png", "buffer": PNG_LOGO}])
        await owner.set_input_files("#bannerFile", files=[{"name": "banner.png", "mimeType": "image/png", "buffer": PNG_BANNER}])
        await submit(owner, "button:has-text('Save brand details')")
        body = await text(owner)
        check("Brand details", "description, short description and minimum save at once", "Brand details saved." in body and "1,500" in body and "since 2017" in body)
        check("Brand details", "processing time shows as a range of days", "Processing time" in body and "10–15 days" in body)
        tags = await owner.eval_on_selector_all(".vp-taglist li", "els => els.map(e => e.textContent.trim())")
        check("Brand values", "saved with the rest and shown as tags, in the seller's order", tags == ["Women owned", "Hand-finished", "Made in India"], str(tags))
        imgs = await owner.eval_on_selector_all(".vp-brandpreview img", "els => els.map(e => e.naturalWidth)")
        check("Brand details", "logo and banner upload and show as a preview", len(imgs) == 2 and all(w > 0 for w in imgs), str(imgs))
        await owner.screenshot(path=f"{SHOTS}/brand.png", full_page=True)

        # business details with documents
        await owner.click("a[href$='?edit=business']"); await owner.wait_for_url("**edit=business"); await owner.wait_for_selector("#companyName")
        blabels = await owner.eval_on_selector_all("form label[for]", "els => els.map(e => e.textContent.trim())")
        check("Business details", "asks for the brand name (filled with today's) before the company name",
              await owner.input_value("#displayName") == "Urban Store" and [l.split("*")[0].strip() for l in blabels][:2] == ["Brand name", "Company name"], str(blabels[:3]))
        await owner.click("button:has-text('Send for approval')")
        bad = await owner.evaluate("['companyName','addressLine','city','state','postalCode'].filter(id => !document.getElementById(id).checkValidity())")
        check("Business details", "company name and full address are required (stopped before sending)", bad == ["companyName", "addressLine", "city", "state", "postalCode"], str(bad))
        await owner.fill("#companyName", "Urban Store Pvt Ltd"); await owner.fill("#addressLine", "5 Mall Road")
        await owner.fill("#city", "Ludhiana"); await owner.fill("#state", "Punjab"); await owner.fill("#postalCode", "14100")
        await submit(owner, "button:has-text('Send for approval')")
        check("Business details", "a 5-digit PIN code is refused", "6 digits" in await text(owner))
        await owner.fill("#postalCode", "141001")
        await owner.set_input_files("#gstFile", files=[{"name": "gst.pdf", "mimeType": "application/pdf", "buffer": b"<html>not a pdf</html>"}])
        await submit(owner, "button:has-text('Send for approval')")
        check("Business details", "an HTML file named .pdf is refused", "must be a PDF, JPG or PNG" in await text(owner))
        await owner.set_input_files("#gstFile", files=[{"name": "GST certificate.pdf", "mimeType": "application/pdf", "buffer": PDF}])
        await owner.set_input_files("#iecFile", files=[{"name": "IEC.pdf", "mimeType": "application/pdf", "buffer": PDF}])
        await submit(owner, "button:has-text('Send for approval')")
        body = await text(owner)
        check("Business details", "request shows 'Waiting for approval' with the documents", "Waiting for approval" in body and "GST certificate.pdf" in body and "IEC.pdf" in body)
        check("Business details", "nothing changes until approved", admin("vendor", "Urban Store").get("companyName") is None)
        href = await owner.locator(".vp-change a.vp-filelink").first.get_attribute("href")
        st = await owner.evaluate("async (h) => { const r = await fetch(h); return [r.status, r.headers.get('content-type')]; }", href)
        check("Business details", "the vendor can open their own uploaded document", st == [200, "application/pdf"], str(st))
        await submit(owner, "button:has-text('Withdraw request')")
        check("Business details", "withdrawing removes the request", "withdrawn" in await text(owner) and "Waiting for approval" not in await text(owner))

        await owner.click("a[href$='?edit=business']"); await owner.wait_for_url("**edit=business"); await owner.wait_for_selector("#companyName")
        await owner.fill("#companyName", "Urban Store Pvt Ltd"); await owner.fill("#addressLine", "5 Mall Road")
        await owner.fill("#city", "Ludhiana"); await owner.fill("#state", "Punjab"); await owner.fill("#postalCode", "141001")
        await owner.set_input_files("#gstFile", files=[{"name": "GST certificate.pdf", "mimeType": "application/pdf", "buffer": PDF}])
        await submit(owner, "button:has-text('Send for approval')")
        admin("review-change", "Urban Store", "reject")
        await go(owner, "/portal/profile")
        body = await text(owner)
        check("Business details", "a declined request shows the team's reason; details unchanged", "proof of the new address" in body and admin("vendor", "Urban Store").get("companyName") is None)
        await owner.click("a[href$='?edit=business']"); await owner.wait_for_url("**edit=business"); await owner.wait_for_selector("#companyName")
        await owner.fill("#companyName", "Urban Store Pvt Ltd"); await owner.fill("#addressLine", "5 Mall Road")
        await owner.fill("#city", "Ludhiana"); await owner.fill("#state", "Punjab"); await owner.fill("#postalCode", "141001")
        await owner.set_input_files("#gstFile", files=[{"name": "GST certificate.pdf", "mimeType": "application/pdf", "buffer": PDF}])
        await owner.set_input_files("#adCodeFile", files=[{"name": "AD code.png", "mimeType": "image/png", "buffer": PNG_LOGO}])
        await owner.fill("#displayName", "Urban Store Co")
        await submit(owner, "button:has-text('Send for approval')")
        check("Business details", "a new brand name waits for approval like the rest", admin("vendor", "Urban Store").get("displayName") == "Urban Store" and "Urban Store Co" in await text(owner))
        admin("review-change", "Urban Store", "approve")
        await go(owner, "/portal/profile")
        body = await text(owner)
        check("Business details", "after approval the brand name is the new one; seller name and company name are separate rows",
              admin("vendor", "Urban Store").get("displayName") == "Urban Store Co" and all(x in body for x in ["Seller name", "Brand name", "Company name", "Urban Store Co", "Harpreet S."]), body[:300])
        check("Business details", "after approval the company name, address and documents show", all(x in body for x in ["Urban Store Pvt Ltd", "5 Mall Road", "141001", "GST certificate.pdf", "AD code.png"]))
        check("My brand", "profile complete: no reminder, nothing marked required", "complete your profile" not in body.lower() and "Required – not added yet" not in body)
        doc_href = await owner.locator("dl a.vp-filelink").first.get_attribute("href")

        # ------------------------------------------------------------ team
        await go(owner, "/portal/team")
        check("Team", "owner sees the Team page with themselves as Owner", "Harpreet S." in await text(owner) and "Full access" in await text(owner))
        await owner.fill("#email", "not-an-email"); await owner.click("button:has-text('Add and send invite')")
        check("Team", "a badly typed email is stopped before sending", await owner.evaluate("!document.querySelector('#email').checkValidity()"))
        await owner.fill("#name", "Ravi"); await owner.fill("#email", "ravi@urban.example"); await owner.check("#access-view")
        await submit(owner, "button:has-text('Add and send invite')")
        link = await dev_link(owner)
        check("Team", "adding staff sends an invite link (shown on page in dev)", link and "/portal/reset?token=" in link and "Invite sent" in await text(owner))
        check("Team", "new staff shows as Invited", {k: (admin("user", "ravi@urban.example") or {}).get(k) for k in ("status", "role", "access")} == {"status": "invited", "role": "staff", "access": "view"})
        await owner.fill("#email", "owner@urban.example"); await submit(owner, "button:has-text('Add and send invite')")
        check("Team", "an email already in use is refused", "already" in await text(owner))

        # staff accepts invite in a separate browser
        sc = await browser.new_context(**desk); staff = await sc.new_page(); watch(staff, "staff")
        await staff.goto(link); await ready(staff)
        check("Staff invite", "invite link opens 'Welcome – choose your password' for that email", "Welcome" in await text(staff) and "ravi@urban.example" in await text(staff))
        await staff.fill("#password", PW); await staff.fill("#confirm", PW); await submit(staff, "button:has-text('Set password')")
        check("Staff invite", "after setting the password they're asked to sign in", "Your password is set" in await text(staff))
        await staff.goto(link); await ready(staff)
        check("Staff invite", "the invite link can't be used twice", "expired" in await text(staff))
        await login(staff, "ravi@urban.example")
        check("View-only staff", "signs in to Urban Store's orders", staff.url.endswith("/portal") and "#1001" in await text(staff), staff.url + " | " + (await text(staff))[:200].replace("\n", " / "))
        check("View-only staff", "has no Team tab", await staff.locator("nav a[href='/portal/team']").count() == 0)
        await go(staff, "/portal/team")
        check("View-only staff", "opening /portal/team sends them back to orders", staff.url.endswith("/portal"))
        await go(staff, "/portal/profile")
        body = await text(staff)
        check("View-only staff", "business and brand are read-only (only their own seller details are editable)",
              "view-only access" in body and await staff.locator("a[href$='?edit=brand']").count() == 0 and await staff.locator("a[href$='?edit=business']").count() == 0
              and await staff.locator("a[href$='?edit=seller']").count() == 1)
        st = await staff.evaluate("async (h) => (await fetch(h)).status", doc_href)
        check("View-only staff", "can open their vendor's documents", st == 200, str(st))
        await go(staff, "/portal/profile?edit=brand")
        check("View-only staff", "?edit=brand in the address doesn't open the form", await staff.locator("#description").count() == 0)
        st = await staff.evaluate("""async () => { const r = await fetch('/portal/profile?_data=routes%2Fportal.profile', {method:'POST', body:new URLSearchParams({intent:'brand', description:'hacked', minimumOrderValue:'1'})}); return r.status }""")
        check("View-only staff", "a forged save request doesn't change anything", "hacked" not in json.dumps(admin("vendor", "Urban Store")), f"status {st}")

        # owner upgrades to edit
        await go(owner, "/portal/team")
        row = owner.locator("li.vp-person", has_text="ravi@urban.example")
        await row.locator("select[name=access]").select_option("edit"); await submit(owner, row.locator("button:has-text('Save')"))
        check("Team", "owner changes staff access to View and edit", admin("user", "ravi@urban.example")["access"] == "edit")
        await go(staff, "/portal/profile")
        check("Edit staff", "after the change, staff can edit brand and business (no sign-in needed)",
              await staff.locator("a[href$='?edit=brand']").count() == 1 and await staff.locator("a[href$='?edit=business']").count() == 1)
        check("Edit staff", "still no Team tab", await staff.locator("nav a[href='/portal/team']").count() == 0)

        # deactivate
        await go(owner, "/portal/team")
        row = owner.locator("li.vp-person", has_text="ravi@urban.example")
        await submit(owner, row.locator("button:has-text('Deactivate')"))
        await go(staff, "/portal")
        check("Team", "deactivating staff signs them out at once", staff.url.endswith("/portal/login"))
        await login(staff, "ravi@urban.example")
        check("Team", "deactivated staff can't sign in", not staff.url.endswith("/portal"))
        row = owner.locator("li.vp-person", has_text="ravi@urban.example")
        await submit(owner, row.locator("button:has-text('Reactivate')"))
        await login(staff, "ravi@urban.example")
        check("Team", "reactivated staff can sign in again", staff.url.endswith("/portal"))
        owner.once("dialog", lambda d: asyncio.ensure_future(d.accept()))
        row = owner.locator("li.vp-person", has_text="ravi@urban.example")
        await submit(owner, row.locator("button:has-text('Remove')"))
        check("Team", "removing staff deletes their access", admin("user", "ravi@urban.example") is None)
        await go(staff, "/portal")
        check("Team", "removed staff are signed out", staff.url.endswith("/portal/login"))
        await sc.close()

        # ------------------------------------------------------------ another vendor can't see Urban Store
        admin("approve-signup", "meera@newbrand.example", "Ashnur")
        ac = await browser.new_context(**desk); ash = await ac.new_page(); watch(ash, "ashnur")
        await login(ash, "meera@newbrand.example")
        body = await text(ash)
        check("Isolation", "approved applicant sees Ashnur orders only", ash.url.endswith("/portal") and "#1003" in body and "#1001" not in body, ash.url + " | " + body[:200].replace("\n", " / "))
        r = await go(ash, "/portal/orders/19043720134765")
        check("Isolation", "Ashnur opening Urban Store's order #1001 gets 'not found'", r.status == 404)
        await go(ash, "/portal/orders/19043720298605")
        check("Isolation", "on the shared order #1003, Ashnur sees only candles", "Candle" in await text(ash) and "Sunglass" not in await text(ash))
        st = await ash.evaluate("async (h) => (await fetch(h)).status", doc_href)
        check("Isolation", "Ashnur can't open Urban Store's GST document (not found)", st == 404, str(st))
        await ac.close()

        # ------------------------------------------------------------ team view from Shopify admin
        h = admin("teamview", "Urban Store")
        tc = await browser.new_context(**desk); tv = await tc.new_page(); watch(tv, "teamview")
        await tv.goto(f"{B}/portal/view?token={h['token']}"); await ready(tv); await settle(tv)
        check("Team view", "the one-time link opens Urban Store's dashboard", tv.url.endswith("/portal") and "33 units waiting" in await text(tv), tv.url)
        check("Team view", "a dark banner says it's a read-only team view", "Setu Store team view of" in await text(tv) and "Read-only" in await text(tv))
        check("Team view", "no Team tab", await tv.locator("nav a[href='/portal/team']").count() == 0)
        await go(tv, "/portal/profile")
        check("Team view", "My brand has no Edit buttons at all", await tv.locator("a[href*='?edit=']").count() == 0)
        st = await tv.evaluate("async () => (await fetch('/portal/profile', {method: 'POST', body: new URLSearchParams({intent: 'seller', name: 'Hacked', phone: '+91 90000 00000'})})).status")
        check("Team view", "a forged save is refused (403)", st == 403 and "Hacked" not in await text(tv), str(st))
        await submit(tv, "button:has-text('Leave team view')")
        await go(tv, "/portal")
        check("Team view", "Leave team view ends it", tv.url.endswith("/portal/login"))
        await tv.goto(f"{B}/portal/view?token={h['token']}"); await ready(tv)
        check("Team view", "the link can't be used twice", "expired" in await text(tv))
        await tc.close()

        # ------------------------------------------------------------ forgot / reset, lockout, sign-out
        fc = await browser.new_context(**desk); f = await fc.new_page(); watch(f, "forgot")
        await go(f, "/portal/forgot"); await f.fill("#email", "nobody@nowhere.example"); await submit(f, "button[type=submit]")
        check("Password reset", "unknown email gets the same 'check your email' answer, no link", "Check your email" in await text(f) and await dev_link(f) is None)
        await go(f, "/portal/forgot"); await f.fill("#email", "owner@urban.example"); await submit(f, "button[type=submit]")
        link = await dev_link(f)
        check("Password reset", "known email gets a reset link", bool(link))
        await f.goto(link); await ready(f)
        await f.fill("#password", "short"); await f.fill("#confirm", "short"); await submit(f, "button[type=submit]")
        check("Password reset", "a weak new password is refused", "at least" in (await text(f)).lower())
        await f.fill("#password", PW2); await f.fill("#confirm", PW2); await submit(f, "button[type=submit]")
        check("Password reset", "new password saved; asked to sign in", "password has been changed" in await text(f))
        await go(owner, "/portal")
        check("Password reset", "resetting signs the owner out everywhere", owner.url.endswith("/portal/login"))
        await login(f, "owner@urban.example", PW)
        check("Password reset", "old password no longer works", not f.url.endswith("/portal"))
        await login(f, "owner@urban.example", PW2)
        check("Password reset", "new password works", f.url.endswith("/portal"))
        await submit(f, ".vp-side-foot button:has-text('Sign out')")
        await go(f, "/portal")
        check("Sign-out", "after signing out, /portal asks to sign in", f.url.endswith("/portal/login"))
        async def err_msg():
            e = f.locator(".vp-msg--error")
            return await e.inner_text() if await e.count() else ""
        await login(f, "nobody@nowhere.example", "Wrong-password-123"); unknown = await err_msg()
        await login(f, "owner@urban.example", "Wrong-password-123"); wrong = await err_msg()
        check("Sign-in", "unknown email and wrong password get the identical message", unknown and unknown == wrong, f"{unknown!r} vs {wrong!r}")
        for _ in range(5):
            await login(f, "owner@urban.example", "Wrong-password-123")
        await login(f, "owner@urban.example", PW2)
        check("Sign-in", "after 5 wrong passwords the right one is refused for 15 minutes", not f.url.endswith("/portal") and ("locked" in (await text(f)).lower() or "too many" in (await text(f)).lower()), (await text(f))[:200])
        await fc.close()
        await c.close()

        # ------------------------------------------------------------ mobile
        subprocess.run(["npx", "tsx", "tests/e2e/helper.mts", "clear-logins"], cwd=REPO, env=ENV, capture_output=True)
        mc = await browser.new_context(**mob); m = await mc.new_page(); watch(m, "mobile")
        await login(m, "owner@urban.example", PW2)
        tabs = m.locator("nav.vp-tabs a")
        n = await tabs.count()
        boxes = [await tabs.nth(i).bounding_box() for i in range(n)]
        check("Mobile", "5 bottom tabs on one row: Home, Orders, To ship, Earnings, My brand",
              n == 5 and len({round(b["y"]) for b in boxes}) == 1 and [t.split("\n")[0].strip().rstrip("0123456789") for t in await tabs.all_inner_texts()] == ["Home", "Orders", "To ship", "Earnings", "My brand"])
        await go(m, "/portal/profile")
        check("Mobile", "owners reach Team from My brand", await m.locator("a.vp-teamlink[href='/portal/team']").is_visible())
        sw = await m.evaluate("document.documentElement.scrollWidth")
        check("Mobile", "no sideways scrolling on My orders", sw <= 390, f"scrollWidth {sw}")
        for path in ["/portal?range=all", "/portal/orders", "/portal/earnings?range=all", "/portal/reviews", "/portal/profile", "/portal/team", "/portal/ship", "/portal/orders/19043720298605"]:
            await go(m, path)
            sw = await m.evaluate("document.documentElement.scrollWidth")
            if sw > 390:
                check("Mobile", f"no sideways scrolling on {path}", False, f"scrollWidth {sw}")
        else:
            check("Mobile", "no sideways scrolling on Dashboard, My orders, Earnings, Reviews, My brand, Team, What to ship, order detail", True)
        await m.screenshot(path=f"{SHOTS}/mobile-order.png", full_page=True)
        await go(m, "/portal/reviews")
        await m.screenshot(path=f"{SHOTS}/mobile-reviews.png", full_page=True)
        await go(m, "/portal")
        check("Mobile", "Reviews is reachable on a phone from the dashboard", await m.locator("a.vp-ratingline:visible").count() == 1)
        await mc.close()

        # ------------------------------------------------------------ seller terms and the sign-in pages' settings
        # Last, because from here on everyone has terms to accept.
        subprocess.run(["npx", "tsx", "tests/e2e/helper.mts", "clear-logins"], cwd=REPO, env=ENV, capture_output=True)
        published = admin("publish-terms")
        check("Seller terms", "the team publishes version 1", bool(published and published.get("ok") and published.get("version") == 1), str(published))
        admin("look", "#1f3a5f", "Welcome back to Setu Store", "Need help? Write to the Setu Store team.")

        tc2 = await browser.new_context(**desk); t = await tc2.new_page(); watch(t, "terms")
        await go(t, "/portal/login")
        body = await text(t)
        panel = await t.evaluate("getComputedStyle(document.querySelector('.vp-auth-side')).backgroundColor")
        check("Settings", "the sign-in page shows the team's title, help line and brand colour",
              "Welcome back to Setu Store" in body and "Need help? Write to the Setu Store team." in body and panel == "rgb(31, 58, 95)", panel)
        await t.screenshot(path=f"{SHOTS}/settings-signin.png")

        await go(t, "/portal/signup")
        check("Seller terms", "the registration form asks to accept the terms, unticked",
              await t.locator("#terms").count() == 1 and not await t.locator("#terms").is_checked() and "Seller Terms and Conditions" in await text(t))
        check("Seller terms", "the terms window is closed until asked for", not await t.locator("dialog.vp-dialog").is_visible())
        await t.fill("#name", "Tara Terms"); await t.fill("#brandName", "Tara Textiles"); await t.fill("#email", "tara@terms.example"); await t.fill("#phone", "+91 98765 00000"); await t.fill("#password", PW)
        await submit(t, "button[type=submit]")
        check("Seller terms", "no account without accepting: the form comes back saying so, with what was typed",
              "/portal/signup" in t.url and "Please read and accept the Seller Terms and Conditions" in await text(t) and await t.input_value("#name") == "Tara Terms")
        check("Seller terms", "nothing was created", admin("user", "tara@terms.example") is None)

        await t.click(".vp-terms-check a")
        dlg = t.locator("dialog.vp-dialog")
        await dlg.wait_for(state="visible", timeout=4000)
        dtext = await dlg.inner_text()
        check("Seller terms", "the link opens the terms in a window over the page, on the same tab",
              "/portal/signup" in t.url and len(tc2.pages) == 1 and "Seller Terms and Conditions" in dtext and "Version 1, in effect from" in dtext)
        check("Seller terms", "the window lists the sections and shows headings, paragraphs and points",
              "In these terms" in dtext and await dlg.locator(".vp-terms-toc li").count() >= 12 and await dlg.locator(".vp-terms h3").count() >= 12
              and await dlg.locator(".vp-terms ul li").count() >= 10 and "[" not in dtext)
        box = await dlg.bounding_box()
        check("Seller terms", "the window fits the screen with its buttons always in view",
              box["width"] <= 780 and box["height"] <= 900 * 0.9 and await dlg.locator(".vp-dialog-foot .vp-btn").last.is_visible(), str(box))
        await t.wait_for_timeout(400)
        await t.screenshot(path=f"{SHOTS}/terms-dialog.png")
        await dlg.locator(".vp-terms-toc a").nth(8).click()
        await t.wait_for_timeout(900)
        top = await dlg.locator(".vp-dialog-body").evaluate("e => e.scrollTop")
        behind = await t.evaluate("window.scrollY")
        check("Seller terms", "a section in the list jumps to it inside the window, and the page behind stays put", top > 300 and behind == 0 and "#" not in t.url, f"scrollTop {top}, page {behind}, {t.url}")
        await t.screenshot(path=f"{SHOTS}/terms-dialog-scrolled.png")
        await t.keyboard.press("Escape")
        check("Seller terms", "Esc closes the window without accepting", not await dlg.is_visible() and not await t.locator("#terms").is_checked())
        await t.click(".vp-terms-check a")
        await dlg.wait_for(state="visible", timeout=4000)
        await dlg.locator("button:has-text('I accept these terms')").click()
        check("Seller terms", "“I accept these terms” closes the window and ticks the box", not await dlg.is_visible() and await t.locator("#terms").is_checked())
        await t.fill("#password", PW)
        await submit(t, "button[type=submit]")
        try:
            await t.wait_for_url(lambda u: "/portal/pending" in u, timeout=6000)
        except Exception:
            pass
        u = admin("user", "tara@terms.example")
        check("Seller terms", "with the terms accepted the account is created and the acceptance recorded", "/portal/pending" in t.url and bool(u) and u.get("termsVersion") == 1, f"{t.url} {u}")

        await go(t, "/portal/terms")
        check("Seller terms", "the terms can be read on a page of their own", "Seller Terms and Conditions" in await text(t) and await t.locator(".vp-terms h3").count() >= 12)
        await tc2.close()

        # Someone who already had an account is asked at their next sign-in.
        ec = await browser.new_context(**desk); ex = await ec.new_page(); watch(ex, "terms-existing")
        await login(ex, "owner@urban.example", PW2)
        check("Seller terms", "an existing seller is taken to the terms before anything else", ex.url.endswith("/portal/terms/accept") and "Please read Setu Store's seller terms" in await text(ex), ex.url)
        await go(ex, "/portal/orders")
        check("Seller terms", "no other page opens until they accept", ex.url.endswith("/portal/terms/accept"), ex.url)
        await ex.screenshot(path=f"{SHOTS}/terms-accept.png")
        await ex.check("input[name=accept]")
        await submit(ex, "button:has-text('Accept and continue')")
        try:
            await ex.wait_for_url(lambda u: u.rstrip("/").endswith("/portal"), timeout=6000)
        except Exception:
            pass
        check("Seller terms", "after accepting they are in, and are not asked again", ex.url.rstrip("/").endswith("/portal") and (admin("user", "owner@urban.example") or {}).get("termsVersion") == 1, ex.url)
        await go(ex, "/portal/orders")
        check("Seller terms", "the portal opens as usual afterwards", ex.url.endswith("/portal/orders"), ex.url)
        await ec.close()

        # On a phone the terms take the whole screen.
        pc = await browser.new_context(**mob); ph = await pc.new_page(); watch(ph, "terms-mobile")
        await go(ph, "/portal/signup")
        await ph.click(".vp-terms-check a")
        mdlg = ph.locator("dialog.vp-dialog")
        await mdlg.wait_for(state="visible", timeout=4000)
        mbox = await mdlg.bounding_box()
        sw = await ph.evaluate("document.documentElement.scrollWidth")
        check("Seller terms", "on a phone the terms fill the screen, with no sideways scrolling and the buttons in view",
              round(mbox["width"]) == 390 and mbox["height"] >= 800 and sw <= 390 and await mdlg.locator("button:has-text('I accept these terms')").is_visible(), f"{mbox} sw {sw}")
        await ph.wait_for_timeout(400)
        await ph.screenshot(path=f"{SHOTS}/terms-dialog-mobile.png")
        await pc.close()

        # Without scripts the link still leads to the terms, and the form still refuses without the tick.
        nc = await browser.new_context(**desk, java_script_enabled=False); nj = await nc.new_page()
        await nj.goto(B + "/portal/signup")
        check("Seller terms", "without scripts the link goes to the terms page", await nj.locator(".vp-terms-check a").get_attribute("href") == "/portal/terms")
        await nc.close()

        # ------------------------------------------------------------ vendor status: Needs approval
        subprocess.run(["npx", "tsx", "tests/e2e/helper.mts", "clear-logins"], cwd=REPO, env=ENV, capture_output=True)
        rc = await browser.new_context(**desk); rv = await rc.new_page(); watch(rv, "vendor-review")
        await login(rv, "owner@urban.example", PW2)
        check("Vendor status", "an active vendor's owner is in the portal", rv.url.rstrip("/").endswith("/portal"), rv.url)
        admin("vendor-status", "Urban Store", "pending")
        await go(rv, "/portal/orders")
        body = await text(rv)
        check("Vendor status", "Needs approval: the signed-in owner is moved to the under-review page, with no orders",
              rv.url.endswith("/portal/pending") and "account is under review" in body and "Urban Store" in body and "#100" not in body, rv.url)
        await rv.screenshot(path=f"{SHOTS}/vendor-under-review.png")
        await rv.context.clear_cookies()
        await login(rv, "owner@urban.example", PW2)
        check("Vendor status", "Needs approval: signing in again also lands on the under-review page", rv.url.endswith("/portal/pending"), rv.url)
        admin("vendor-status", "Urban Store", "paused")
        await go(rv, "/portal")
        check("Vendor status", "Paused: the owner is signed out", "/portal/login" in rv.url, rv.url)
        admin("vendor-status", "Urban Store", "active")
        await login(rv, "owner@urban.example", PW2)
        await go(rv, "/portal/orders")
        check("Vendor status", "Active again: orders are back", rv.url.endswith("/portal/orders") and "#100" in await text(rv), rv.url)

        # ------------------------------------------------------------ products
        admin("products", "Urban Store")
        await go(rv, "/portal/products")
        body = await text(rv)
        check("Products", "The list shows the vendor's own products, 25 to a page, and none of another vendor's",
              "32 products" in body and await rv.locator(".vp-table--products tbody tr").count() == 25 and "Page 1 of 2" in body and "Ashnur" not in body, body[:200])
        check("Products", "Products is in the sidebar", await rv.locator(".vp-nav a[href='/portal/products'][aria-current='page']").count() == 1)
        tabs = await rv.locator(".vp-seg a").all_inner_texts()
        check("Products", "Every status has a tab with its count", [t.replace("\n", "") for t in tabs] == ["All32", "Active16", "Draft4", "Unlisted4", "Requires approval3", "Disapproved1", "Archived4"], str(tabs))
        await rv.screenshot(path=f"{SHOTS}/products-list.png", full_page=True)
        await rv.locator(".vp-table--products tbody input[type=checkbox]").nth(0).check()
        await rv.locator(".vp-table--products tbody input[type=checkbox]").nth(2).check()
        check("Products", "Ticking rows counts them and switches on Export selected",
              "2 selected" in await rv.locator(".vp-pickbar").inner_text() and await rv.locator(".vp-pickbar button", has_text="Export selected").is_enabled()
              and "URB-" in " ".join(await rv.locator(".vp-table--products td.vp-skucol").all_inner_texts())
              and (await rv.locator(".vp-table--products tbody tr").first.bounding_box())["height"] <= 48)
        await rv.locator(".vp-table--products thead input[type=checkbox]").check()
        check("Products", "The box in the heading ticks the whole page", "25 selected" in await rv.locator(".vp-pickbar").inner_text())
        await rv.locator(".vp-seg a", has_text="Disapproved").click(); await settle(rv)
        check("Products", "The Disapproved tab lists the disapproved product, and starts with nothing ticked",
              await rv.locator(".vp-table--products tbody tr").count() == 1 and "Brass Diya" in await text(rv) and await rv.locator(".vp-pickbar button").count() == 0, rv.url)
        hidden = not await rv.locator(".vp-table--products .vp-reason > div").is_visible()
        await rv.locator(".vp-table--products .vp-reason summary").click()
        check("Products", "The icon beside Disapproved opens the team's reason", hidden and await rv.locator(".vp-table--products .vp-reason > div").is_visible() and "antique finish" in await rv.locator(".vp-table--products .vp-reason > div").inner_text())
        await rv.screenshot(path=f"{SHOTS}/products-disapproved-reason.png")
        await go(rv, "/portal/products")
        await rv.fill(".vp-prodsearch input", "urb-15"); await rv.keyboard.press("Enter"); await settle(rv)
        body = await text(rv)
        check("Products", "Search by SKU finds the product and the counts follow", "Handloom Cushion Cover 15" in body and await rv.locator(".vp-table--products tbody tr").count() == 1 and "Export this list (1)" in body, rv.url)
        await rv.fill(".vp-prodsearch input", "ash-pil"); await rv.keyboard.press("Enter"); await settle(rv)
        check("Products", "Another vendor's SKU finds nothing", "No product matches" in await text(rv) and "Ashnur" not in await text(rv))
        await go(rv, "/portal/products?sort=price_high&page=2")
        check("Products", "Sorting and the second page work together", "Page 2 of 2" in await text(rv) and await rv.locator(".vp-table--products tbody tr").count() == 7, rv.url)
        r = await rv.request.get(B + "/portal/products/export")
        check("Products", "Without a connection to the store the export says so, and sends no file", r.status == 503 and "could not read your products" in await r.text() and "content-disposition" not in r.headers, str(r.status))
        await go(rv, "/portal")
        check("Products", "The dashboard links to the list with the count", "32 products, 1 disapproved" in await text(rv))
        # ------------------------------------------------------------ product form
        await go(rv, "/portal/products")
        await rv.locator("a.vp-btn", has_text="Add product").click(); await settle(rv)
        body = await text(rv)
        check("Product form", "Add product opens the form with every section",
              rv.url.endswith("/portal/products/new") and all(x in body for x in ["Title and description", "Pictures and video", "Prices and variants", "Stock, shipping and tax", "How it is organised", "Search listing"]), rv.url)
        await rv.fill("#p-title", "Brass Diya, set of 4")
        await rv.locator(".vp-rt-box").click(); await rv.keyboard.type("Solid brass, hand finished.")
        await rv.keyboard.press("Control+A"); await rv.locator(".vp-rt-btn[aria-label='Bold']").click()
        html = await rv.locator(".vp-rt-box").inner_html()
        check("Product form", "The description editor makes text bold", "<b>" in html or "<strong>" in html or "font-weight" in html, html[:120])
        rows = lambda: rv.locator(".vp-vtable tbody tr")
        check("Product form", "A plain product starts with one price row", await rows().count() == 1)
        await rv.fill(".vp-vtable tbody tr >> nth=0 >> input[aria-label^='Price']", "240")
        await rv.locator("#p-tiers").check()
        names = await rv.locator(".vp-vtable tbody th").all_inner_texts()
        price2 = await rv.locator(".vp-vtable tbody tr >> nth=1 >> input[aria-label^='Price']").input_value()
        check("Product form", "Price by order quantity adds the three tiers, each starting from the price typed", names == ["5-49 units", "50-99 units", "100+ units"] and price2 == "240", str(names) + price2)
        await rv.locator("button", has_text="Add an option like size or colour").click()
        await rv.fill("#p-opt-1", "Finish")
        add = rv.locator(".vp-opt >> nth=1 >> .vp-addval input")
        await add.fill("Antique"); await add.press("Enter"); await add.fill("Polished"); await add.press("Enter")
        names = await rv.locator(".vp-vtable tbody th").all_inner_texts()
        check("Product form", "A second option multiplies the variants", len(names) == 6 and names[0] == "5-49 units / Antique" and names[5] == "100+ units / Polished", str(names))
        await rv.locator(".vp-opt >> nth=1 >> .vp-optvals input >> nth=0").fill("Antique gold")
        check("Product form", "Renaming a value renames its variants", (await rv.locator(".vp-vtable tbody th").all_inner_texts())[0] == "5-49 units / Antique gold")
        await rv.locator(".vp-opt >> nth=1 >> button[aria-label='Remove Polished']").click()
        check("Product form", "Removing a value removes its variants", await rows().count() == 3)
        await rv.screenshot(path=f"{SHOTS}/product-form.png", full_page=True)
        await rv.set_input_files(".vp-media-add input[type=file]", {"name": "diya.png", "mimeType": "image/png", "buffer": PNG_LOGO}); await settle(rv)
        tile = await rv.locator(".vp-media li").inner_text()
        check("Product form", "A picture that cannot be sent on says so on its tile, and does not block saving",
              "could not be sent" in tile and await rv.locator(".vp-savebar .vp-btn >> nth=1").is_enabled(), tile)
        await rv.locator(".vp-media button", has_text="Remove").click()
        await rv.set_input_files(".vp-media-add input[type=file]", {"name": "notes.txt", "mimeType": "text/plain", "buffer": b"hello"})
        check("Product form", "A file that is not a picture is refused in the form", "is not a PNG, JPG or WebP image" in await text(rv) and await rv.locator(".vp-media li").count() == 0)
        await rv.locator(".vp-savebar .vp-btn", has_text="Save as draft").click(); await settle(rv)
        body = await text(rv)
        check("Product form", "When the store can't be reached the form says nothing was saved, and keeps what was typed",
              "could not be reached" in body and await rv.input_value("#p-title") == "Brass Diya, set of 4" and await rows().count() == 3 and rv.url.endswith("/portal/products/new"), body[:200])
        await rv.fill("#p-title", "Brass Diya, set of 6")
        await rv.locator(".vp-back").click(); await rv.wait_for_timeout(300)
        asked = await rv.locator(".vp-leave").is_visible() and rv.url.endswith("/portal/products/new")
        await rv.locator(".vp-leave button", has_text="Stay").click()
        stayed = rv.url.endswith("/portal/products/new") and await rv.input_value("#p-title") == "Brass Diya, set of 6"
        await rv.locator(".vp-back").click(); await rv.wait_for_timeout(300)
        await rv.locator(".vp-leave button", has_text="Leave").click(); await settle(rv)
        check("Product form", "Leaving with unsaved entries asks first; Stay keeps them, Leave goes", asked and stayed and rv.url.endswith("/portal/products"), rv.url)
        r = await rv.request.get(B + "/portal/products/doesnotexist")
        check("Product form", "A product id that is not the vendor's own is not found", r.status in (404, 503), str(r.status))

        # ------------------------------------------------------------ many products in one go
        await go(rv, "/portal/products")
        first = rv.locator(".vp-table--products tbody tr").first
        await first.locator(".vp-rowmenu summary").click()
        items = await first.locator(".vp-rowmenu > div > *").all_inner_texts()
        box = await first.locator(".vp-rowmenu > div").bounding_box()
        check("Products in bulk", "A row's three dots open its menu: Edit, the status changes that fit, Delete",
              items[0] == "Edit" and items[-1] == "Delete…" and len(items) >= 3 and box["x"] + box["width"] <= rv.viewport_size["width"], str(items))
        await rv.locator(".vp-table--products tbody tr").last.locator(".vp-rowmenu summary").click()
        last = await rv.locator(".vp-table--products tbody tr").last.locator(".vp-rowmenu > div").bounding_box()
        row = await rv.locator(".vp-table--products tbody tr").last.bounding_box()
        check("Products in bulk", "On the last rows the menu opens upwards, inside the list", last["y"] + last["height"] <= row["y"] + 4, str(last))
        await rv.keyboard.press("Escape")
        await go(rv, "/portal/products")
        boxes = rv.locator(".vp-table--products tbody input[type=checkbox]")
        await boxes.nth(0).check(); await boxes.nth(1).check()
        bar = await rv.locator(".vp-pickbar").inner_text()
        check("Products in bulk", "Ticked rows get Edit selected, a status change and Delete beside the count",
              "2 selected" in bar and "Edit selected" in bar and await rv.locator("#bulk-what option").all_inner_texts() == ["Submit for approval", "Move to Draft", "Make Unlisted", "Delete…"]
              and await rv.evaluate("document.documentElement.scrollWidth <= window.innerWidth"), bar)
        await rv.screenshot(path=f"{SHOTS}/products-bulk-bar.png")
        await rv.select_option("#bulk-what", "delete-ask")
        await rv.locator(".vp-pickbar button", has_text="Apply").click(); await settle(rv)
        body = await text(rv)
        check("Products in bulk", "Delete asks first, naming how many, and nothing is deleted yet", "Delete 2 products?" in body and "Keep them" in body and "32" in await rv.locator(".vp-seg a").first.inner_text())
        await rv.locator("a", has_text="Keep them").click(); await settle(rv)
        check("Products in bulk", "Keep them puts the question away", "Delete 2 products?" not in await text(rv))
        await rv.select_option("select[name=per]", "100"); await settle(rv)
        check("Products in bulk", "The list can show 100 products to a page, and remembers the choice",
              await rv.locator(".vp-table--products tbody tr").count() == 32 and "per=100" in rv.url and await rv.locator(".vp-pager").count() == 0)
        await go(rv, "/portal/products")
        check("Products in bulk", "Coming back, the list is still at 100 a page", await rv.locator(".vp-table--products tbody tr").count() == 32 and await rv.locator("select[name=per]").input_value() == "100")
        await rv.select_option("select[name=per]", "25"); await settle(rv)
        check("Products in bulk", "And back to 25 a page", await rv.locator(".vp-table--products tbody tr").count() == 25)
        # The bulk editor's page has no store to read from here, so only its frame is checked: the menu folds away by itself.
        await rv.goto(B + "/portal/products/edit"); await settle(rv)
        check("Products in bulk", "Opening the bulk editor folds the side menu away for the widest sheet, without changing the choice kept for other pages",
              await rv.evaluate("document.querySelector('.vp-side').getBoundingClientRect().width") < 80 and "No products to edit" in await text(rv))
        await go(rv, "/portal/products")
        check("Products in bulk", "Back on the list the menu is as it was", await rv.evaluate("document.querySelector('.vp-side').getBoundingClientRect().width") > 200)
        await go(rv, "/portal/products/add-several")
        body = await text(rv)
        check("Products in bulk", "Add several opens a sheet of lines: name, type, SKU, price, MSRP, stock",
              all(x in body for x in ["Add several products", "One line makes one product", "Save all as drafts", "Save & submit all for approval"]) and await rv.locator("input[name^='title.']").count() == 8)
        await rv.locator("button", has_text="Add 5 more lines").click()
        await rv.fill("input[name='title.0']", "Clay Lamp")
        check("Products in bulk", "More lines can be added without losing what is typed", await rv.locator("input[name^='title.']").count() == 13 and await rv.locator("input[name='title.0']").input_value() == "Clay Lamp")
        await rv.screenshot(path=f"{SHOTS}/products-add-several.png")
        await rv.locator("button", has_text="Save all as drafts").click(); await settle(rv)
        body = await text(rv)
        check("Products in bulk", "With the store out of reach nothing is saved, the page says so and keeps what was typed",
              "could not be reached" in body and await rv.locator("input[name='title.0']").input_value() == "Clay Lamp", body[:200])

        # ------------------------------------------------------------ the menu at the side
        await go(rv, "/portal")
        size = rv.viewport_size
        side_w = "document.querySelector('.vp-side').getBoundingClientRect().width"
        await rv.set_viewport_size({"width": size["width"], "height": 420})
        m = await rv.evaluate("(() => { const s = document.querySelector('.vp-side'); s.scrollTop = 99999; const b = document.querySelector('.vp-side-foot button').getBoundingClientRect(); return { scrolls: s.scrollHeight > s.clientHeight, moved: s.scrollTop > 0, bottom: b.bottom, h: window.innerHeight, fits: document.documentElement.scrollWidth <= window.innerWidth }; })()")
        check("Menu", "In a short window the side menu scrolls by itself, down to Sign out", m["scrolls"] and m["moved"] and m["bottom"] <= m["h"] + 1 and m["fits"], str(m))
        await rv.screenshot(path=f"{SHOTS}/menu-short-window.png")
        await rv.set_viewport_size(size)
        await rv.locator(".vp-side-fold").click()
        w = await rv.evaluate(side_w)
        check("Menu", "The menu folds away to the left, to a strip of icons",
              w < 80 and not await rv.locator(".vp-nav-label").first.is_visible() and await rv.locator(".vp-nav a[title='Products']").is_visible()
              and await rv.locator(".vp-side-fold").get_attribute("aria-expanded") == "false", str(w))
        await rv.locator(".vp-nav a[title='Products']").click(); await settle(rv)
        await rv.reload(); await settle(rv)
        check("Menu", "Folded, an icon still opens its page, and the menu stays folded on other pages and after a reload",
              rv.url.endswith("/portal/products") and await rv.evaluate(side_w) < 80 and await rv.evaluate("document.documentElement.scrollWidth <= window.innerWidth"))
        await rv.screenshot(path=f"{SHOTS}/menu-folded.png")
        await rv.locator(".vp-side-fold").click()
        check("Menu", "The same button brings the menu back",
              await rv.evaluate(side_w) > 200 and await rv.locator(".vp-nav-label").first.is_visible() and await rv.locator(".vp-side-fold").get_attribute("aria-expanded") == "true")

        # ------------------------------------------------------------ product import
        await go(rv, "/portal/products")
        await rv.locator("a.vp-btn", has_text="Import").click(); await settle(rv)
        body = await text(rv)
        check("Product import", "The upload page asks what to do with products the vendor already has, with overwrite chosen",
              await rv.locator("#mode-overwrite").is_checked() and not await rv.locator("#mode-new").is_checked()
              and all(x in body for x in ["Products in the file that you already have", "Overwrite my matching products", "Add everything as new products"]))
        check("Product import", "Import opens the upload page with the steps and the starting files",
              rv.url.endswith("/portal/products/import") and all(x in body for x in ["Import products from a CSV or Excel file", "Upload and check", "Your products as CSV", "Template for Excel", "Template as CSV", "No file has been uploaded yet."]), rv.url)
        r = await rv.request.get(B + "/portal/products/import/template")
        tpl = await r.text()
        check("Product import", "The template downloads as a CSV with the columns and an example product",
              r.status == 200 and "attachment" in r.headers.get("content-disposition", "") and "URL handle" in tpl and "Order Quantity" in tpl and "Vendor" not in tpl.splitlines()[0], str(r.status))
        r = await rv.request.get(B + "/portal/products/import/template?format=xlsx")
        xl = await r.body()
        check("Product import", "The template also downloads as an Excel workbook", r.status == 200 and xl[:2] == b"PK" and "spreadsheetml" in r.headers.get("content-type", "") and ".xlsx" in r.headers.get("content-disposition", ""), str(r.status))
        await rv.set_input_files("#import-file", {"name": "template.xlsx", "mimeType": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "buffer": xl})
        await rv.locator("button", has_text="Upload and check").click(); await settle(rv)
        await rv.wait_for_timeout(2600); await settle(rv)
        body = await text(rv)
        check("Product import", "An Excel workbook is taken like a CSV file: its product is read and listed",
              "/portal/products/import/" in rv.url and "template.xlsx" in body and "Example Brass Diya, set of 4" in body, body[:200])
        await go(rv, "/portal/products/import")
        # A file with the seller's own column names: the columns are matched first.
        supplier = b'Item Name,Code,Colour,MRP,Wholesale Price,Available,Photo,Remarks\r\nBrass Bell,BB-01,Gold,"1,200",800,Yes,https://pics.example/bell.jpg,fast seller\r\nBrass Bell,BB-02,Antique,"1,200",850,No,,\r\n'
        await rv.set_input_files("#import-file", {"name": "supplier list.csv", "mimeType": "text/csv", "buffer": supplier})
        await rv.locator("button", has_text="Upload and check").click(); await settle(rv)
        body = await text(rv)
        map_url = rv.url
        check("Product import", "A file with its own column names opens the matching page, filled in with a first guess",
              map_url.endswith("/map") and "Match the columns of supplier list.csv" in body and "2 rows and 8 columns" in body
              and await rv.locator("select[name=f0]").input_value() == "Title" and await rv.locator("select[name=f4]").input_value() == "Price"
              and await rv.locator("select[name=f3]").input_value() == "Compare-at price" and await rv.locator("select[name=f7]").input_value() == "", body[:200])
        check("Product import", "The examples show what will be imported, and a word in the stock column is pointed out",
              "1200" in await rv.locator("tr:has(select[name=f3]) .vp-map-result").inner_text() and "This is a word, not a quantity" in body)
        await rv.fill("input[name=percent4]", "-")
        await rv.fill("input[name=percent4]", "10")
        await rv.fill("input[name=yes5]", "25")
        await rv.fill("input[name=before1]", "SUP1-")
        body = await text(rv)
        check("Product import", "Changing a value shows at once: a prefix on the SKU, 10% on the price, Yes/No as stock",
              "SUP1-BB-01" in body and "880.00" in body and "935.00" in body and "This is a word, not a quantity" not in body
              and await rv.locator("tr:has(select[name=f5]) .vp-map-result").inner_text() == "25\n0", await rv.locator("tr:has(select[name=f5]) .vp-map-result").inner_text())
        await rv.select_option("select[name=f3]", "Price")
        check("Product import", "Two columns on one field are refused on the page, and the file can't be checked until that is put right",
              "are both matched to Price" in await text(rv) and await rv.locator("button", has_text="Check the file").is_disabled())
        await rv.select_option("select[name=f3]", "Compare-at price")
        await rv.fill("#map-save-as", "Supplier list")
        await rv.screenshot(path=f"{SHOTS}/product-import-map.png", full_page=True)
        check("Product import", "With the matching in order the file can be checked", await rv.locator("button", has_text="Check the file").is_enabled())
        await rv.locator("button", has_text="Check the file").click(); await settle(rv)
        await rv.wait_for_timeout(2600); await settle(rv)
        body = await text(rv)
        check("Product import", "The matched file goes on to the usual check, on the upload's own page",
              not rv.url.endswith("/map") and "supplier list.csv" in body and "You matched this file's columns yourself" in body and "not imported: Remarks" in body and "Brass Bell" in body, body[:300])
        await rv.locator("button", has_text="Change the column matching").click(); await settle(rv)
        body = await text(rv)
        check("Product import", "The matching can be changed before anything is imported; it comes back as it was left, and the saved one is offered",
              rv.url.endswith("/map") and await rv.locator("input[name=before1]").input_value() == "SUP1-" and await rv.locator("input[name=percent4]").input_value() == "10"
              and "Saved matchings" in body and await rv.locator("#map-preset option").first.inner_text() == "Supplier list")
        await go(rv, "/portal/products/import")
        check("Product import", "An upload that waits for its columns is listed as such", "Waiting for you to match the columns" in await text(rv))
        await rv.set_input_files("#import-file", {"name": "two bowls.csv", "mimeType": "text/csv", "buffer": b"Title,URL handle,Price,Status\r\nBlue Bowl,blue-bowl,120,draft\r\nRed Bowl,red-bowl,abc,draft\r\n"})
        await rv.locator("label[for=mode-new]").click()
        await rv.screenshot(path=f"{SHOTS}/product-import-choice.png", full_page=True)
        await rv.locator("button", has_text="Upload and check").click(); await settle(rv)
        await rv.wait_for_timeout(2600); await settle(rv)
        body = await text(rv)
        check("Product import", "An upload gets its own page; without a connection to the store it stops, says so, and can be started again",
              "/portal/products/import/" in rv.url and "two bowls.csv" in body and "could not be reached" in body and await rv.locator("button", has_text="Check the file again").count() == 1 and "Blue Bowl" in body and "Red Bowl" in body, body[:300])
        check("Product import", "The upload's page says which choice it was uploaded with", "Uploaded with “Add everything as new products”" in body, body[:200])
        await rv.screenshot(path=f"{SHOTS}/product-import-job.png", full_page=True)
        await go(rv, "/portal/products/import")
        check("Product import", "The upload is listed under Your uploads, with its choice", "two bowls.csv" in await text(rv) and "Stopped" in await text(rv) and "Added as new products" in await text(rv))
        await rv.screenshot(path=f"{SHOTS}/product-import.png", full_page=True)
        r = await rv.request.get(B + "/portal/products/import/doesnotexist")
        check("Product import", "An upload that is not the vendor's own is not found", r.status == 404, str(r.status))

        ph = await browser.new_context(**mob); pp = await ph.new_page(); watch(pp, "products-phone")
        await login(pp, "owner@urban.example", PW2)
        await go(pp, "/portal/products")
        check("Products", "On a phone the list is cards, and nothing is wider than the screen",
              await pp.locator(".vp-cards--products li").first.is_visible() and not await pp.locator(".vp-table--products").is_visible()
              and await pp.evaluate("document.documentElement.scrollWidth <= window.innerWidth"))
        await pp.screenshot(path=f"{SHOTS}/products-list-phone.png")
        # The menu on a phone: every page, behind the Menu button in the top bar.
        await go(pp, "/portal")
        side = pp.locator("#vp-side")
        check("Menu", "On a phone the side menu is out of the way and the top bar has a Menu button",
              await pp.locator(".vp-menu-btn").is_visible() and not await side.is_visible() and await pp.locator(".vp-menu-btn").get_attribute("aria-expanded") == "false")
        await pp.locator(".vp-menu-btn").click(); await pp.wait_for_timeout(350)
        names = await side.locator(".vp-nav a").all_inner_texts()
        box = await side.bounding_box()
        check("Menu", "Menu slides the side menu in with every page, not only the five in the tab bar",
              await side.is_visible() and box["x"] >= 0 and box["width"] <= 300 and all(any(n.startswith(x) for n in names) for x in ["Dashboard", "My orders", "What to ship", "Products", "Earnings", "My brand", "Reviews", "Team"])
              and await pp.locator(".vp-menu-btn").get_attribute("aria-expanded") == "true" and await pp.evaluate("document.documentElement.scrollWidth <= window.innerWidth"), str(names))
        await pp.screenshot(path=f"{SHOTS}/menu-phone-open.png")
        await pp.keyboard.press("Escape"); await pp.wait_for_timeout(350)
        check("Menu", "Escape closes it", not await side.is_visible())
        await pp.locator(".vp-menu-btn").click(); await pp.wait_for_timeout(350)
        await pp.mouse.click(370, 400); await pp.wait_for_timeout(350)
        check("Menu", "A tap beside the menu closes it", not await side.is_visible())
        await pp.locator(".vp-menu-btn").click(); await pp.wait_for_timeout(350)
        await side.locator(".vp-side-close").click(); await pp.wait_for_timeout(350)
        check("Menu", "Its Close button closes it", not await side.is_visible())
        await pp.locator(".vp-menu-btn").click(); await pp.wait_for_timeout(350)
        await side.locator(".vp-nav a", has_text="Reviews").click(); await settle(pp); await pp.wait_for_timeout(350)
        check("Menu", "Choosing a page opens it and puts the menu away", pp.url.endswith("/portal/reviews") and not await side.is_visible())
        phone_size = pp.viewport_size
        await pp.set_viewport_size({"width": 820, "height": 1100})
        await pp.locator(".vp-menu-btn").click(); await pp.wait_for_timeout(350)
        check("Menu", "A tablet gets the same Menu button and menu", await side.is_visible() and await side.locator(".vp-nav a", has_text="Team").is_visible())
        await pp.screenshot(path=f"{SHOTS}/menu-tablet-open.png")
        await pp.keyboard.press("Escape"); await pp.set_viewport_size(phone_size)
        await go(pp, "/portal/products/new")
        await pp.locator("#p-tiers").check()
        bar = await pp.locator(".vp-savebar").bounding_box(); tabs = await pp.locator(".vp-tabs").bounding_box()
        check("Product form", "On a phone the form fits the screen and the save bar sits above the tab bar",
              await pp.evaluate("document.documentElement.scrollWidth <= window.innerWidth") and bar and tabs and bar["y"] + bar["height"] <= tabs["y"] + 1, f"{bar} {tabs}")
        await pp.screenshot(path=f"{SHOTS}/product-form-phone.png")
        await go(pp, "/portal/products/import")
        check("Product import", "On a phone the import page fits the screen", await pp.evaluate("document.documentElement.scrollWidth <= window.innerWidth") and await pp.locator("#import-file").is_visible())
        await go(pp, "/portal/products/add-several")
        check("Products in bulk", "On a phone Add several fits the screen, one line to a block", await pp.evaluate("document.documentElement.scrollWidth <= window.innerWidth") and await pp.locator("input[name='title.0']").is_visible())
        await pp.goto(map_url); await settle(pp)
        check("Product import", "On a phone the matching page fits the screen, one column to a block",
              await pp.evaluate("document.documentElement.scrollWidth <= window.innerWidth") and await pp.locator("select[name=f0]").is_visible() and (await pp.locator(".vp-map-table thead").bounding_box())["width"] <= 1)
        await pp.screenshot(path=f"{SHOTS}/product-import-map-phone.png", full_page=True)
        await ph.close()

        # ------------------------------------------------------------ Language / Translations (the team rewords the panel's texts in the app)
        # The helper runs outside the server, which reads the wording again within 15 seconds.
        admin("texts-set", "My orders", "All my orders", "Sign out", "Log out", "Your items", "Items of yours",
              "Enter a valid email address.", "That email does not look right.", "People who can sign in for {brand}. Staff never manage other people; only owners can.", "The {brand} crew.")
        await rv.wait_for_timeout(16000)
        await go(rv, "/portal/orders")
        body = await text(rv)
        check("Translations", "the team's wording shows in the panel: a heading, a menu entry and a button",
              (await rv.inner_text("#orders-title")).strip() == "All my orders" and "Log out" in body and "Sign out" not in body and "Items of yours" in body and "Your items" not in body, body[:200])
        check("Translations", "stored content is left alone: order numbers and the seller's own name", "#1001" in body and "Harpreet" in body)
        await rv.click("nav.vp-nav a[href='/portal/team']"); await rv.wait_for_url("**/portal/team"); await settle(rv)
        body = await text(rv)
        check("Translations", "moving to another page without a reload keeps the team's wording, values included", "Log out" in body and "crew." in body and "{brand}" not in body, body[:300])
        await rv.fill("#email", "not-an-email"); await rv.evaluate("for (const f of document.querySelectorAll('form')) f.noValidate = true")
        await submit(rv, "button:has-text('Add and send invite')")
        check("Translations", "a message from the server uses the team's wording", "That email does not look right." in await text(rv))
        admin("texts-clear")
        await rv.wait_for_timeout(16000)
        await go(rv, "/portal/orders")
        body = await text(rv)
        check("Translations", "putting the built-in wording back restores every text", (await rv.inner_text("#orders-title")).strip() == "My orders" and "Sign out" in body and "Your items" in body and "Log out" not in body)
        await rc.close()

        await browser.close()

    # ------------------------------------------------------------ report
    fails = [r for r in results if not r[2]]
    print(f"\n{len(results) - len(fails)} passed, {len(fails)} failed")
    noisy = [e for e in console_errors if "404" not in e[1] and "Failed to load resource" not in e[1]]
    print(f"console errors: {len(noisy)}")
    for e in noisy[:20]:
        print("  ", e)
    json.dump({"results": results, "console": console_errors}, open(os.path.join(SHOTS, "results.json"), "w"), indent=1)


asyncio.run(main())

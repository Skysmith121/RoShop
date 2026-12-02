"""Real-browser check of the dashboard (Chromium via Playwright) against the local dev server.
The server runs the real Worker and bot logic on FAKE D1 and FAKE Discord, so this verifies the real
dashboard files, CSP and browser behaviour, not real Cloudflare or Discord.
Run:  node test/browser/devServer.js 4173 &   then   python3 test/browser/ui_check.py
"""
import json, sys, urllib.request
from playwright.sync_api import sync_playwright, expect

BASE = "http://127.0.0.1:4173"
G = "123456789012345001"
NEW = "123456789012345999"
results = []

def check(name, fn):
    try:
        fn(); results.append((name, True, ""))
    except Exception as e:  # noqa
        results.append((name, False, str(e).splitlines()[0][:200]))

def session(user="owner"):
    return json.load(urllib.request.urlopen(f"{BASE}/__dev/session?user={user}"))["cookie"]

with sync_playwright() as p:
    browser = p.chromium.launch()

    def new_page(user=None, width=1280):
        ctx = browser.new_context(viewport={"width": width, "height": 900})
        if user:
            name, value = session(user).split("=", 1)
            ctx.add_cookies([{"name": name, "value": value, "url": BASE}])
        page = ctx.new_page()
        page.errors = []
        page.on("pageerror", lambda e: page.errors.append(str(e)))
        page.on("console", lambda m: page.errors.append(m.text) if m.type == "error" else None)
        return page

    # 1 login page
    pg = new_page()
    def t1():
        pg.goto(BASE); expect(pg.locator("#login-btn")).to_be_visible()
        assert not [e for e in pg.errors if "Content Security Policy" in e or "pageerror" in e or ("Failed to load resource" not in e)], pg.errors
    check("login page renders with no console or CSP errors", t1)

    # owner
    pg = new_page("owner")
    def t2():
        pg.goto(BASE)
        expect(pg.get_by_text("Owned Server")).to_be_visible(); expect(pg.get_by_text("Brand New Server")).to_be_visible()
        expect(pg.get_by_role("link", name="Set up shop")).to_be_visible()
    check("owner sees both servers (one set up, one not)", t2)
    def t3():
        pg.goto(f"{BASE}/#/g/{G}")
        expect(pg.get_by_role("heading", name="Welcome back")).to_be_visible()
        for label in ["Home", "Transactions", "Shop panel", "Settings", "Notifications", "Access"]:
            expect(pg.locator("nav.sidebar").get_by_role("link", name=label)).to_be_visible()
        for label in ["Bot status", "Discord Gateway", "Last heartbeat"]:
            expect(pg.locator(".bot-strip").get_by_text(label)).to_be_visible()
        for label in ["Transactions", "Shop panel", "Settings", "Notifications", "Access"]:
            expect(pg.locator("nav.home-cards").get_by_role("link", name=label)).to_be_visible()
    check("owner home shows the welcome, the bot status strip and a card for every section", t3)
    def t4():
        pg.goto(f"{BASE}/#/g/{G}/transactions")
        expect(pg.locator("#ledger tbody tr")).to_have_count(3)
    check("transactions page lists the resolved orders", t4)
    def t5():
        pg.goto(f"{BASE}/#/g/{G}/settings")
        expect(pg.get_by_role("heading", name="Payment methods")).to_be_visible()
        pg.locator("#cfg-name").fill("Kuya Jun Robux Hub"); pg.locator("#save-settings").click()
        expect(pg.get_by_text("Saved. The bot")).to_be_visible()
    check("settings save works and says the bot will pick it up", t5)
    def t6():
        pg.goto(f"{BASE}/#/g/{G}/panel")
        expect(pg.locator("#publish-panel")).to_be_enabled()
        pg.locator("#publish-panel").click()
        expect(pg.get_by_text("Panel published").first).to_be_visible(timeout=15000)
    check("publishing the panel is queued, shown as progress, and completes via the bot", t6)
    def t7():
        pg.goto(f"{BASE}/#/g/{G}/access")
        expect(pg.get_by_text("Administrator permission does not give anyone access")).to_be_visible()
        pg.locator("#grant-role").select_option(index=0); pg.locator("#add-grant").click()
        pg.locator("#save-access").click()
        expect(pg.get_by_text("Saved. The bot is being updated")).to_be_visible(timeout=10000)
    check("owner can grant a role access (Access page)", t7)
    def t8():
        pg.goto(f"{BASE}/#/g/{G}/webhooks")
        expect(pg.get_by_text("Not set up").first).to_be_visible()
        pg.locator("#setup-webhook").click()
        expect(pg.get_by_text("The webhook is ready")).to_be_visible(timeout=15000)
        expect(pg.locator(".pill", has_text="Active")).to_be_visible()
        pg.locator("#test-webhook").click()
        expect(pg.get_by_text("Test message sent")).to_be_visible(timeout=10000)
        body = pg.content()
        assert "discord.com/api/webhooks" not in body and "tok_" not in body
    check("webhook set up via the bot, test message sent, no token or URL in the page", t8)
    def t9():
        pg.goto(f"{BASE}/#/g/{NEW}/setup")
        expect(pg.locator("#create-shop")).to_be_visible()
        pg.locator("#create-shop").click()
        expect(pg.get_by_text("The bot is not in this server").first).to_be_visible(timeout=15000)
    check("setup failure is shown clearly (bot not in that server)", t9)
    def t10():
        pg2 = new_page("owner")
        pg2.route("**/api/guilds/*/webhook", lambda r: r.fulfill(status=401, content_type="application/json", body=json.dumps({"error": "reauth_required", "message": "Please confirm it is you to continue."})) if r.request.method == "PUT" else r.continue_())
        pg2.goto(f"{BASE}/#/g/{G}/webhooks"); expect(pg2.locator("#setup-webhook")).to_be_visible()
        pg2.locator("#setup-webhook").click()
        link = pg2.locator("#reauth"); expect(link).to_be_visible()
        href = link.get_attribute("href"); assert "reauth=1" in href and "next=%23%2Fg%2F" in href, href
    check("a sensitive action asks for a fresh login and returns to the same page", t10)
    def t11():
        pg.goto(f"{BASE}/#/g/{G}/access")  # reachable page; confirm no uncaught errors during the whole owner session
        assert not [e for e in pg.errors if "Failed to load resource" not in e], pg.errors
    check("no uncaught script errors during the owner session", t11)

    # staff: only what the owner granted (view + transactions)
    st = new_page("staff")
    def t12():
        st.goto(BASE); st.get_by_role("link", name="Open dashboard").click()
        nav = st.locator("nav.sidebar")
        expect(nav.get_by_role("link", name="Home")).to_be_visible(); expect(nav.get_by_role("link", name="Transactions")).to_be_visible()
        for label in ["Settings", "Shop panel", "Notifications", "Access"]:
            expect(nav.get_by_role("link", name=label)).to_have_count(0)
    check("a granted role sees only the sections it was granted", t12)
    def t13():
        st.goto(f"{BASE}/#/g/{G}/access"); expect(st.get_by_text("do not have permission")).to_be_visible()
        st.goto(f"{BASE}/#/g/{G}/settings"); expect(st.get_by_text("do not have permission")).to_be_visible()
    check("opening a page without permission is refused in the UI", t13)

    # mobile layout
    mb = new_page("owner", width=390)
    def t14():
        mb.goto(f"{BASE}/#/g/{G}"); expect(mb.get_by_role("heading", name="Kuya Jun Robux")).to_be_visible()
        over = mb.evaluate("document.documentElement.scrollWidth - window.innerWidth")
        assert over <= 1, f"horizontal overflow {over}px"
    check("phone-sized layout has no horizontal overflow", t14)
    browser.close()

ok = all(r[1] for r in results)
for name, passed, why in results: print(("PASS " if passed else "FAIL ") + name + ("" if passed else f"  -> {why}"))
print(f"\n{sum(r[1] for r in results)}/{len(results)} passed")
sys.exit(0 if ok else 1)

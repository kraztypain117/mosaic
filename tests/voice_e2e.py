"""Two-browser voice/video test through the SFU.

Requires: pip install playwright && playwright install chromium
Usage:    python tests/voice_e2e.py http://localhost:8080 USER1 PASS1 USER2 PASS2

Both users must already be members of a space that has a voice channel.
Checks that audio flows both ways and that a camera reaches the other side.
"""
import asyncio, json, sys
from playwright.async_api import async_playwright

BASE, U1, P1, U2, P2 = sys.argv[1:6]
ARGS = ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"]
STATS = """async () => { const pc = window.__mosaicVoice.pc; if (!pc) return null; const r = await pc.getStats();
  const o = {state: pc.connectionState, audio: 0, video: 0};
  r.forEach(s => { if (s.type === 'inbound-rtp') o[s.kind] += s.bytesReceived }); return o }"""
CONNECTED = "window.__mosaicVoice.pc && window.__mosaicVoice.pc.connectionState === 'connected'"

async def login(browser, user, pw):
    page = await (await browser.new_context(permissions=["microphone", "camera"], bypass_csp=True)).new_page()  # bypass_csp: the harness evaluates JS strings
    await page.goto(BASE)
    await page.fill("input[autocomplete=username]", user)
    await page.fill("input[type=password]", pw)
    await page.click("button.primary")
    await page.wait_for_selector(".channel-row")
    return page

async def main():
    failures = 0
    def check(ok, label):
        nonlocal failures
        print(("PASS " if ok else "FAIL ") + label)
        failures += 0 if ok else 1
    async with async_playwright() as p:
        browser = await p.chromium.launch(args=ARGS)
        a, b = await login(browser, U1, P1), await login(browser, U2, P2)
        for page in (a, b):
            await page.click(".channel-row:has-text('🔊')")
            await page.wait_for_function(CONNECTED, timeout=20000)
        await a.click(".call-controls button[title='Turn on camera']")
        await a.wait_for_timeout(5000)
        sa, sb = await a.evaluate(STATS), await b.evaluate(STATS)
        print(json.dumps({U1: sa, U2: sb}))
        check(sa["audio"] > 10_000, f"{U1} receives {U2}'s audio")
        check(sb["audio"] > 10_000, f"{U2} receives {U1}'s audio")
        check(sb["video"] > 10_000, f"{U2} receives {U1}'s camera")
        await browser.close()
    sys.exit(1 if failures else 0)

asyncio.run(main())

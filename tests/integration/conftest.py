import pytest
from playwright.async_api import async_playwright

# An offline stand-in for synchronous GM storage. A separate key prefix lets
# synthetic settings survive navigation and be shared by same-origin test tabs.
GM_STORAGE = """
    window.__GRAB160_ENABLE_TEST_HOOKS__ = true;
    window.GM_getValue = (key, fallback) => {
        const raw = localStorage.getItem('synthetic-gm:' + key);
        return raw === null ? fallback : JSON.parse(raw);
    };
    window.GM_setValue = (key, value) => localStorage.setItem('synthetic-gm:' + key, JSON.stringify(value));
    window.GM_deleteValue = key => localStorage.removeItem('synthetic-gm:' + key);
"""


@pytest.fixture
async def chromium_page():
    # A fresh transient context: no local profile, authentication or live network.
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(headless=True)
        # Routes still fulfill synthetic responses, but a redirect that bypasses
        # Playwright routing cannot escape to the real network.
        context = await browser.new_context(service_workers="block", offline=True)
        try:
            await context.add_init_script(GM_STORAGE)
            yield await context.new_page()
        finally:
            await context.close()
            await browser.close()

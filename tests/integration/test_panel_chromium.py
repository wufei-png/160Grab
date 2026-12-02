import pytest

from tests.contracts.booking.scenarios import USERSCRIPT

PANEL = "#grab160-doctor-page-poller-panel"
HOOKS = "__GRAB160_DOCTOR_POLLER_TEST_HOOKS__"


async def open_panel(page):
    await page.context.route(
        "**/*",
        lambda route: route.fulfill(content_type="text/html", body="<main></main>"),
    )
    await page.goto(
        "https://synthetic.invalid/doctors/index/unit_id-u/dep_id-d/docid-doc.html"
    )
    await page.evaluate(USERSCRIPT.read_text(encoding="utf-8"))
    return page.locator(PANEL)


async def test_settings_edits_preserve_unrestricted_or_explicit_hours(chromium_page):
    page = chromium_page
    panel = await open_panel(page)
    await page.evaluate(f"""{HOOKS}.writeSettings({{
        booking:{{autoReturnAfterSubmitFailure:true}},
        session:{{keepAliveIntervalSeconds:120}}, pacing:{{bookingRetryMs:[2000,3000]}}
    }})""")
    await panel.locator('[data-action="settings"]').click()
    await panel.locator('[data-setting="member.memberLabel"]').fill("SYN_LABEL")
    await panel.locator("[data-save-settings]").click()

    async def saved_hours():
        return await page.evaluate(f"{HOOKS}.readSettings().filters.hours")

    assert await saved_hours() == []
    saved = await page.evaluate(f"{HOOKS}.readSettings()")
    assert saved["booking"]["autoReturnAfterSubmitFailure"] is True
    assert saved["session"]["keepAliveIntervalSeconds"] == 120
    assert saved["pacing"]["bookingRetryMs"] == [2000, 3000]
    await panel.locator("[data-add-hour]").click()
    await panel.get_by_label("时段开始").fill("13:30")
    await panel.get_by_label("时段结束").fill("14:30")
    await panel.locator("[data-save-settings]").click()
    assert await saved_hours() == ["13:30-14:30"]
    assert await panel.get_by_label("时段开始").input_value() == "13:30"
    await panel.locator("[data-remove-hour]").click()
    await panel.locator("[data-save-settings]").click()
    assert await saved_hours() == []
    assert await panel.locator("[data-hour-row]").count() == 0


@pytest.mark.parametrize("width", [360, 1100])
async def test_primary_actions_fit_and_view_changes_preserve_edits(
    chromium_page, width
):
    page = chromium_page
    await page.set_viewport_size({"width": width, "height": 640})
    panel = await open_panel(page)
    start = panel.locator('[data-action="start"]')
    stop = panel.locator('[data-action="stop"]')
    for button in (start, stop):
        assert await button.evaluate("""button => {
            const panel = button.closest('[id]');
            const r = button.getBoundingClientRect();
            const p = panel.getBoundingClientRect();
            return panel.scrollTop === 0 && r.top >= p.top && r.bottom <= p.bottom
                && r.right <= p.right && r.width >= 80;
        }""")
    assert await panel.get_by_role("button", name="开始", exact=True).is_enabled()
    assert (
        await panel.get_by_role("button", name="概览", exact=True).get_attribute(
            "aria-current"
        )
        == "page"
    )
    await page.evaluate(f"""() => {{
        const h = {HOOKS};
        h.writeState({{...h.readState(), pollAttempt:'<span data-synthetic-counter>123</span>',
            sessionRecoveryAttempts:'<span data-synthetic-counter>1</span>'}});
    }}""")
    await panel.locator('[data-action="main"]').click()
    assert await panel.locator("[data-synthetic-counter]").count() == 0
    assert await panel.evaluate("p => p.scrollWidth === p.clientWidth")
    await panel.get_by_role("button", name="设置", exact=True).click()
    field = panel.locator('[data-setting="member.memberLabel"]')
    await field.fill("SYN_UNSAVED_LABEL")
    await page.evaluate(f"{HOOKS}.setSummary('info', 'Stopped.')")
    assert await field.input_value() == "SYN_UNSAVED_LABEL"
    assert await panel.locator("[aria-current=page]").inner_text() == "设置"
    assert await panel.evaluate("p => p.scrollWidth === p.clientWidth")
    assert await panel.locator('button:not([type="button"])').count() == 0

import asyncio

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


async def test_pending_verification_preserves_settings_feedback(chromium_page):
    page = chromium_page
    panel = await open_panel(page)
    await page.evaluate(f"{HOOKS}.beginAttempt(['SYN_PENDING'])")
    await panel.locator('[data-action="settings"]').click()
    zone = panel.locator('[data-setting="schedule.timezone"]')
    save = panel.locator("[data-save-settings]")
    message = panel.locator("[data-panel-summary-message]")
    await zone.fill("Synthetic/Invalid")
    await save.click()
    assert "设置未保存" in await message.inner_text()
    assert await zone.input_value() == "Synthetic/Invalid"
    await zone.fill("Asia/Shanghai")
    await save.click()
    assert await message.inner_text() == "设置已保存。"
    await panel.locator('[data-action="main"]').click()
    assert "待核对" in await message.inner_text()
    assert await panel.locator('[data-action="start"]').is_disabled()
    assert await page.evaluate(f"{HOOKS}.readJournal().audit") == []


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


async def test_verification_applies_only_to_the_displayed_attempt(chromium_page):
    page = chromium_page
    await page.set_viewport_size({"width": 360, "height": 640})
    panel = await open_panel(page)
    assert await panel.locator('[data-action^="resolve-"]').count() == 0
    empty = await page.evaluate(f"""async () => {{
        const h = {HOOKS};
        h.writeState({{...h.readState(), running:true}});
        const resolved = await h.resolvePending(false);
        return [resolved, h.readState().running, localStorage.getItem(h.JOURNAL_KEY)];
    }}""")
    assert empty == [False, True, None]
    first, second = await page.evaluate(f"""async () => {{
        const h = {HOOKS};
        const first = await h.beginAttempt(['SYN_FIRST']);
        const other = {{...first, attempt_id:'1'.repeat(32), booking_ref:'2'.repeat(64)}};
        const journal = h.readJournal();
        journal.attempts.push(other);
        await h.writeJournal(journal);
        return [first.attempt_id, other.attempt_id];
    }}""")
    await panel.locator('[data-action="main"]').click()
    assert await panel.locator('[data-action="start"]').is_disabled()
    assert await panel.evaluate("p => p.scrollWidth === p.clientWidth")
    assert first in await panel.get_by_role("region", name="核对未决预约").inner_text()
    prompts = []

    async def answer(dialog):
        prompts.append(dialog.message)
        if len(prompts) == 1:
            await dialog.dismiss()
        else:
            await dialog.accept()

    page.on("dialog", answer)
    await panel.locator('[data-action="resolve-booked"]').click()
    assert await page.evaluate(f"{HOOKS}.readJournal().audit") == []
    await panel.locator('[data-action="resolve-booked"]').click()
    await page.wait_for_function(f"{HOOKS}.readJournal().audit.length === 1")
    assert first in prompts[0] and first in prompts[1]
    assert second in await panel.get_by_role("region", name="核对未决预约").inner_text()
    assert await panel.locator('[data-action="start"]').is_disabled()
    await panel.locator('[data-action="resolve-not-booked"]').click()
    await page.wait_for_function(f"{HOOKS}.readJournal().audit.length === 2")
    audit = await page.evaluate(f"{HOOKS}.readJournal().audit")
    assert [(r["attempt_id"], r["state"]) for r in audit] == [
        (first, "CONFIRMED_SUCCESS"),
        (second, "CONFIRMED_NO_EFFECT"),
    ]
    assert second in prompts[-1]
    assert await panel.locator('[data-action^="resolve-"]').count() == 0


async def test_other_tab_resolving_first_preserves_its_verified_outcome(chromium_page):
    page = chromium_page
    panel = await open_panel(page)
    attempt = await page.evaluate(f"{HOOKS}.beginAttempt(['SYN_RACE'])")
    await panel.locator('[data-action="main"]').click()
    other = await page.context.new_page()
    await other.goto(page.url)
    await other.evaluate(USERSCRIPT.read_text(encoding="utf-8"))
    await other.evaluate(f"""() => {{
        navigator.locks.request({HOOKS}.JOURNAL_LOCK,
            () => new Promise(resolve => {{ window.unlock = resolve; }}));
    }}""")
    await other.wait_for_function("typeof unlock === 'function'")
    await other.evaluate(
        f"""id => {{ window.verified = {HOOKS}.finishAttempt(id, 'CONFIRMED_NO_EFFECT', true); }}""",
        attempt["attempt_id"],
    )
    page.on("dialog", lambda dialog: dialog.accept())
    await panel.locator('[data-action="resolve-booked"]').click()
    await other.evaluate("async () => { unlock(); await verified; }")
    await panel.locator('[data-action="resolve-booked"]').wait_for(state="detached")
    audit = await page.evaluate(f"{HOOKS}.readJournal().audit")
    assert [(r["attempt_id"], r["state"]) for r in audit] == [
        (attempt["attempt_id"], "CONFIRMED_NO_EFFECT")
    ]


async def test_verification_waits_for_an_inflight_controller(chromium_page):
    page = chromium_page
    panel = await open_panel(page)
    await page.evaluate(f"""() => {{
        const h = {HOOKS};
        window.active = h.withBrowserLeader(async () => {{
            await h.beginAttempt(['SYN_INFLIGHT']);
            await new Promise(resolve => {{ window.finish = resolve; }});
        }});
    }}""")
    await page.wait_for_function("typeof finish === 'function'")
    await panel.locator('[data-action="main"]').click()
    prompts = []
    notified = asyncio.Event()

    async def accept(dialog):
        prompts.append(dialog.type)
        await dialog.accept()
        if dialog.type == "alert":
            notified.set()

    page.on("dialog", accept)
    await panel.locator('[data-action="resolve-not-booked"]').click()
    await asyncio.wait_for(notified.wait(), timeout=5)
    assert await page.evaluate(
        f"{HOOKS}.ownsBrowserLeader() && {HOOKS}.submissionBlocked()"
    )
    await page.evaluate("async () => { finish(); await active; }")
    assert prompts == ["confirm", "alert"]
    assert await page.evaluate(f"{HOOKS}.readJournal().audit") == []

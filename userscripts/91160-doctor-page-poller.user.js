// ==UserScript==
// @name         160Grab 91160 Doctor Page Poller
// @namespace    https://github.com/wufei-png/160Grab
// @version      0.3.8
// @description  Poll a real 91160 doctor detail page, jump into ystep1, and optionally submit the booking form.
// @author       OpenAI Codex
// @match        https://www.91160.com/doctors/index/*
// @match        https://www.91160.com/guahao/ystep1/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        unsafeWindow
// @run-at       document-idle
// ==/UserScript==

(function () {
  "use strict";

  const SETTINGS_KEY = "grab160.doctorPagePoller.settings.v2";
  const STATE_KEY = "grab160.doctorPagePoller.state.v2";
  const PANEL_POSITION_KEY = "grab160.doctorPagePoller.panelPosition.v2";
  const PANEL_ID = "grab160-doctor-page-poller-panel";
  const PANEL_TOOLTIP_ID = "grab160-doctor-page-poller-tooltip";
  const SCRIPT_VERSION = "0.3.8";
  const PLACEHOLDER_VALUES = new Set(["", "...", "null", "undefined", "<member_id>"]);
  const RATE_LIMIT_PATTERNS = [
    "单位时间内访问次数过多",
    "访问次数过多",
    "访问过于频繁",
    "操作过于频繁",
  ];
  const LOG_LEVELS = ["debug", "info", "warn", "error"];
  const DISABLE_AUTO_START = Boolean(
    globalThis.__GRAB160_DOCTOR_POLLER_DISABLE_AUTO_START__,
  );
  let lastResolvedUserKey = null;
  let lastResolvedUserKeySource = null;
  let activeControllerId = null;
  let manualStartControllerId = null;

  const CONFIG_DEFAULTS = {
    runtime: {
      autoStart: false,
      startAt: null,
      startBlocked: false,
    },
    schedule: { timezone: "Asia/Shanghai", lateStartGraceSeconds: 30 },
    target: {
      unitId: null,
      depId: null,
      doctorId: null,
    },
    member: {
      memberId: null,
      memberLabel: null,
    },
    address: {
      province: null,
      city: null,
      area: null,
      detail: null,
    },
    filters: {
      startDate: null,
      weeks: [],
      days: [],
      hours: [],
    },
    pacing: {
      pollMs: [3000, 5000],
      pageActionMs: [400, 900],
      bookingSubmitSettleMs: [3500, 4500],
      bookingRetryMs: [2000, 4000],
      rateLimitCooldownMs: [15000, 25000],
    },
    booking: {
      submitMode: "auto",
      autoSubmit: true,
      maxPreSubmitAttempts: 3,
      autoReturnAfterSubmitFailure: false,
      diseaseDescription: null,
      clinicCard: null,
    },
    session: {
      recoveryEnabled: true,
      keepAliveIntervalSeconds: 240,
      recoveryMaxAttempts: 3,
      recoveryCooldownMs: [3000, 8000],
    },
    logging: {
      level: "info",
      maxEntries: 100,
    },
  };

  function compactText(value) {
    return String(value ?? "").replace(/\s+/g, " ").trim();
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function isPlainObject(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
  }

  function mergeConfig(base, override) {
    const output = clone(base);
    if (!isPlainObject(override)) throw new Error("Invalid settings section.");
    for (const key of Object.keys(base)) {
      if (!Object.hasOwn(override, key)) continue;
      output[key] = isPlainObject(base[key]) ? mergeConfig(base[key], override[key]) : override[key];
    }
    return output;
  }

  function normalizeOptionalValue(value) {
    const text = compactText(value);
    return PLACEHOLDER_VALUES.has(text.toLowerCase()) ? null : text;
  }

  function normalizeBoolean(value, fallback = false) {
    return typeof value === "boolean" ? value : fallback;
  }

  function normalizeInteger(value, fallback, { min = null, max = null } = {}) {
    const parsed = Number.parseInt(String(value), 10);
    if (!Number.isInteger(parsed)) {
      return fallback;
    }
    if (min !== null && parsed < min) {
      return fallback;
    }
    if (max !== null && parsed > max) {
      return fallback;
    }
    return parsed;
  }

  function normalizeRange(value, fallback, { min = 0 } = {}) {
    const source = Array.isArray(value) && value.length === 2 ? value : fallback;
    const first = Math.max(min, Number(source[0]));
    const second = Math.max(min, Number(source[1]));
    if (!Number.isFinite(first) || !Number.isFinite(second)) {
      return clone(fallback);
    }
    return first <= second ? [Math.round(first), Math.round(second)] : [Math.round(second), Math.round(first)];
  }

  function normalizeDateValue(value) {
    const text = compactText(value);
    if (!text) return null;
    if (!validFormDate(text)) throw new Error("Invalid appointment date.");
    return text;
  }

  function timeParts(timestamp, timezone) {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date(timestamp));
    return Object.fromEntries(parts.filter(p => p.type !== "literal").map(p => [p.type, p.value]));
  }

  function wallTimeValue(timestamp, timezone) {
    const p = timeParts(timestamp, timezone);
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
  }

  function normalizeTimezone(value) {
    const text = compactText(value);
    timeParts(0, text); // Validate with the browser's IANA database.
    return text;
  }

  function normalizeStartAtValue(value, timezone = "Asia/Shanghai") {
    const text = compactText(value);
    if (!text) return null;
    const match = text.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?$/);
    if (!match || !validFormDate(match[1]) || Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4] || 0) > 59) throw new Error("Invalid configured start time.");
    const wall = `${match[1]}T${match[2]}:${match[3]}:${match[4] || '00'}`;
    const fraction = Number(match[5] || 0) * 1000;
    if (match[6]) {
      const timestamp = Date.parse(text);
      if (!Number.isFinite(timestamp)) throw new Error("Invalid configured start time.");
      return new Date(timestamp).toISOString();
    }
    // Enumerate nearby zone offsets and round-trip each candidate. A DST fold
    // gives two matches, a gap gives none; neither may silently choose a time.
    const reference = Date.parse(wall + 'Z');
    const candidates = new Set();
    for (let hour = -36; hour <= 36; hour += 6) {
      const sample = reference + hour * 3600000;
      const offset = Date.parse(wallTimeValue(sample, timezone) + 'Z') - sample;
      const candidate = reference - offset;
      if (wallTimeValue(candidate, timezone) === wall) candidates.add(candidate + fraction);
    }
    if (candidates.size !== 1) throw new Error("Ambiguous or nonexistent start time; use an offset ISO time.");
    return new Date([...candidates][0]).toISOString();
  }

  function startAtInputValue(value, timezone) {
    if (!value) return "";
    const timestamp = Date.parse(value);
    const fraction = new Date(timestamp).getUTCMilliseconds();
    return wallTimeValue(timestamp, timezone) + (fraction ? `.${String(fraction).padStart(3, '0')}` : '');
  }

  function scheduleDate(timezone, timestamp = Date.now()) {
    return wallTimeValue(timestamp, timezone).slice(0, 10);
  }

  function normalizeHourEndpoint(value) {
    const text = compactText(value);
    const integerMatch = text.match(/^(\d{1,2})$/);
    if (integerMatch) {
      return `${String(Number(integerMatch[1])).padStart(2, "0")}:00`;
    }
    const halfHourMatch = text.match(/^(\d{1,2})\.(0|5)$/);
    if (halfHourMatch) {
      return `${String(Number(halfHourMatch[1])).padStart(2, "0")}:${
        halfHourMatch[2] === "5" ? "30" : "00"
      }`;
    }
    const preciseMatch = text.match(/^(\d{1,2}):(\d{2})$/);
    if (preciseMatch) {
      const hour = Number(preciseMatch[1]);
      const minute = Number(preciseMatch[2]);
      if (hour < 0 || hour > 23 || ![0, 30].includes(minute)) {
        throw new Error("Hour endpoints must use 00 or 30 minute precision.");
      }
      return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
    }
    throw new Error("Invalid hour format.");
  }

  function normalizeHourValue(value) {
    const text = compactText(value);
    const parts = text.split("-");
    if (parts.length !== 2) {
      throw new Error("Invalid hour format. Use HH:MM-HH:MM, H-H, H.5-H.");
    }
    const start = normalizeHourEndpoint(parts[0]);
    const end = normalizeHourEndpoint(parts[1]);
    if (!parseTimeRange(`${start}-${end}`)) {
      throw new Error("Hour range start must be earlier than end.");
    }
    return `${start}-${end}`;
  }

  function normalizeHours(values) {
    if (!Array.isArray(values)) {
      throw new Error("Hour filters must be a list.");
    }
    return values.map((value) => normalizeHourValue(value));
  }

  function selectedFilters(values, choices) {
    if (!Array.isArray(values)) throw new Error("Invalid schedule filters.");
    const selected = values.map(value => compactText(value).toLowerCase()).filter(value => choices.includes(value));
    if (values.length && !selected.length) throw new Error("No valid schedule filter selected.");
    return selected;
  }

  function normalizeSettings(rawSettings) {
    const version = rawSettings?.settingsVersion;
    if (version !== undefined && ![1, 2, 3, 4, 5].includes(version)) throw new Error("Unsupported settings version.");
    const merged = mergeConfig(CONFIG_DEFAULTS, rawSettings ?? {});
    const sourceBooking = rawSettings?.booking ?? {};
    // Old generated defaults are indistinguishable from explicit choices. Clear
    // those exact values on migration; re-entry in v4 records an explicit choice.
    if (![4, 5].includes(rawSettings?.settingsVersion)) {
      for (const [key, old] of Object.entries({province:"广东",city:"深圳",area:"南山区"})) {
        if (merged.address[key] === old) merged.address[key] = null;
      }
      if (merged.booking.diseaseDescription === "门诊就诊，具体病情现场面诊沟通") merged.booking.diseaseDescription = null;
    }
    const submitMode = sourceBooking.submitMode === undefined
      ? (sourceBooking.autoSubmit === false ? "manual_confirm" : "auto")
      : sourceBooking.submitMode;
    if (!["auto", "manual_confirm"].includes(submitMode)) throw new Error("Invalid submission mode");
    const timezone = normalizeTimezone(merged.schedule.timezone);
    const grace = Number(merged.schedule.lateStartGraceSeconds);
    if (!Number.isFinite(grace) || grace < 0) throw new Error("Invalid late start grace.");
    return {
      settingsVersion: 5,
      schedule: {timezone, lateStartGraceSeconds: grace},
      runtime: {
        autoStart: normalizeBoolean(merged.runtime.autoStart, false),
        startAt: normalizeStartAtValue(merged.runtime.startAt, timezone),
        startBlocked: merged.runtime.startBlocked === true,
      },
      target: {
        unitId: normalizeOptionalValue(merged.target.unitId),
        depId: normalizeOptionalValue(merged.target.depId),
        doctorId: normalizeOptionalValue(merged.target.doctorId),
      },
      member: {
        memberId: normalizeOptionalValue(merged.member.memberId),
        memberLabel: normalizeOptionalValue(merged.member.memberLabel),
      },
      address: {
        province: normalizeOptionalValue(merged.address.province),
        city: normalizeOptionalValue(merged.address.city),
        area: normalizeOptionalValue(merged.address.area),
        detail: normalizeOptionalValue(merged.address.detail),
      },
      filters: {
        startDate: normalizeDateValue(merged.filters.startDate),
        weeks: selectedFilters(merged.filters.weeks, ["1", "2", "3", "4", "5", "6", "7"]).map(Number),
        days: selectedFilters(merged.filters.days, ["am", "pm", "em"]),
        hours: normalizeHours(merged.filters.hours),
      },
      pacing: {
        pollMs: normalizeRange(merged.pacing.pollMs, CONFIG_DEFAULTS.pacing.pollMs, {
          min: CONFIG_DEFAULTS.pacing.pollMs[0],
        }),
        pageActionMs: normalizeRange(
          merged.pacing.pageActionMs,
          CONFIG_DEFAULTS.pacing.pageActionMs,
        ),
        bookingSubmitSettleMs: normalizeRange(
          merged.pacing.bookingSubmitSettleMs,
          CONFIG_DEFAULTS.pacing.bookingSubmitSettleMs,
          { min: 0 },
        ),
        bookingRetryMs: normalizeRange(
          merged.pacing.bookingRetryMs,
          CONFIG_DEFAULTS.pacing.bookingRetryMs,
          { min: 1000 },
        ),
        rateLimitCooldownMs: normalizeRange(
          merged.pacing.rateLimitCooldownMs,
          CONFIG_DEFAULTS.pacing.rateLimitCooldownMs,
          { min: CONFIG_DEFAULTS.pacing.rateLimitCooldownMs[0] },
        ),
      },
      booking: {
        submitMode,
        autoSubmit: submitMode === "auto",
        maxPreSubmitAttempts: Math.min(3, normalizeInteger(
          sourceBooking.maxPreSubmitAttempts ?? sourceBooking.maxSubmitAttemptsPerAppointment,
          CONFIG_DEFAULTS.booking.maxPreSubmitAttempts,
          { min: 1, max: 20 },
        )),
        autoReturnAfterSubmitFailure: normalizeBoolean(
          merged.booking.autoReturnAfterSubmitFailure,
          false,
        ),
        diseaseDescription:
          normalizeOptionalValue(merged.booking.diseaseDescription),
        clinicCard: normalizeOptionalValue(merged.booking.clinicCard),
      },
      session: {
        recoveryEnabled: normalizeBoolean(merged.session.recoveryEnabled, true),
        keepAliveIntervalSeconds: normalizeInteger(
          merged.session.keepAliveIntervalSeconds,
          CONFIG_DEFAULTS.session.keepAliveIntervalSeconds,
          { min: 0 },
        ),
        recoveryMaxAttempts: normalizeInteger(
          merged.session.recoveryMaxAttempts,
          CONFIG_DEFAULTS.session.recoveryMaxAttempts,
          { min: 0, max: 20 },
        ),
        recoveryCooldownMs: normalizeRange(
          merged.session.recoveryCooldownMs,
          CONFIG_DEFAULTS.session.recoveryCooldownMs,
        ),
      },
      logging: {
        level: LOG_LEVELS.includes(merged.logging.level)
          ? merged.logging.level
          : CONFIG_DEFAULTS.logging.level,
        maxEntries: normalizeInteger(merged.logging.maxEntries, 100, {
          min: 10,
          max: 500,
        }),
      },
    };
  }

  const LOG_SCHEMA = 1;
  // Registered fixed workflow messages only; runtime text is never registered.
  const PANEL_MESSAGES = {
    "Address selection failed.": "地址选择失败，请检查预约页。",
    "Booking form did not become ready before submit.": "表单尚未准备好，请检查预约页。",
    "Booking form preparation failed; manual action required.": "表单准备失败，请人工检查。",
    "Booking form prepared; waiting for manual submit.": "表单已就绪，请在预约页人工提交。",
    "Booking form invalid.": "预约表单不符合要求，请人工检查。",
    "Booking settings changed; press Start to review the updated scenario.": "预约设置已变更，核对后可重新开始。",
    "Booking page hit rate limiting.": "预约页访问受限，正在冷却。",
    "Booking submit failed.": "预约提交失败，请核对原站记录。",
    "Booking page loaded while runner is stopped.": "预约页已打开，值守已停止。",
    "Booking submit failed; staying on page.": "提交失败，已停在预约页。",
    "Booking succeeded.": "预约已确认。",
    "Cannot return to doctor page; target is incomplete.": "医生信息不完整，无法返回医生页。",
    "Controller is already active; not starting another loop.": "值守已在运行。",
    "Could not find a submit control on the booking page.": "未找到预约页的提交按钮。",
    "Diagnostic event.": "已记录诊断事件。",
    "Doctor target resolution failed.": "无法识别医生，请检查当前页面。",
    "Login expired; manual login required.": "登录已过期，请手动登录后重新开始。",
    "Matched slot; opening booking page.": "已找到匹配号源，正在打开预约页。",
    "Member selection failed.": "无法确定就诊人，请检查设置。",
    "No bookable matching slot yet.": "暂无符合条件的可预约号源。",
    "Page fetch schedule request failed.": "排班查询失败。",
    "Page jQuery schedule request failed; trying fetch.": "排班查询失败，正在切换读取方式。",
    "Ready. Press Start to poll this doctor page.": "准备就绪，可开始查询。",
    "Redirecting to canonical doctor page.": "正在打开对应的医生详情页。",
    "Schedule date fill failed.": "预约日期填写失败。",
    "Schedule polling hit rate limiting.": "排班查询受限，正在冷却。",
    "Schedule polling request failed.": "排班查询失败。",
    "Session requires manual inspection.": "请人工核对登录状态。",
    "Read-only retry budget exhausted; continue manually.": "只读查询已达重试上限，请人工检查。",
    "Selected member blocked before submit.": "当前就诊人暂时无法提交。",
    "Selected member cannot submit booking.": "当前就诊人无法提交预约。",
    "Session looks expired. Refreshing doctor page before retrying.": "登录状态有变，请检查医生页。",
    "Session recovery disabled; manual login required.": "登录已中断，请手动登录后重新开始。",
    "Settings reset to defaults.": "已恢复默认设置。",
    "Settings saved.": "设置已保存。",
    "Settings validation failed.": "设置未保存，请检查时间设置和扩展存储。",
    "Started.": "已开始值守。",
    "Automatic operation paused; leader unavailable. Continue manually.": "已暂停，请核对其他标签页的运行状态。",
    "Stopped.": "已停止值守。",
    "Submit attempts exhausted; manual action required.": "已达尝试上限，请人工检查。",
    "Submitted booking form.": "已点击提交，请核对原站记录。",
    "Submitted booking form; runner paused to avoid duplicate submit.": "已点击提交并暂停，请核对原站记录。",
    "Submission outcome unknown; verify original site records.": "提交结果待核对，请查看原站预约记录。",
    "This userscript only supports 91160 doctor detail and ystep1 pages.": "请在医生详情页或预约页使用脚本。",
    "Triggered booking follow-up action.": "已执行预约后续操作。",
    "Unsupported booking page URL.": "无法识别预约页地址。",
    "Userscript failed; manual action required.": "脚本已停止，请人工检查。",
    "Waited for booking page initialization before submit.": "预约页已完成初始化等待。",
    "Waiting for booking page initialization before submit.": "正在等待预约页初始化。",
    "Waiting for configured start time.": "正在等待设定的启动时间。",
    "Scheduled start missed; manual confirmation required.": "已错过计划启动时间，请人工确认。",
    "Saved settings require manual correction.": "已保存的设置需要修正。",
  };
  const SAFE_DETAIL_COUNTS = new Set(["attempt", "pollAttempt", "delayMs", "slotCount", "count", "status"]);
  const SAFE_DETAIL_FLAGS = new Set(["ready", "success", "ticketPresent", "randstrPresent"]);

  function safeLogMessage(message) {
    return typeof message === "string" && Object.hasOwn(PANEL_MESSAGES, message)
      ? message : "Diagnostic event.";
  }

  function safeLogDetail(detail) {
    if (!isPlainObject(detail)) return "";
    const output = {};
    for (const [key, value] of Object.entries(detail)) {
      if (SAFE_DETAIL_COUNTS.has(key) && typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1e9) output[key] = value;
      if (SAFE_DETAIL_FLAGS.has(key) && typeof value === "boolean") output[key] = value;
    }
    return JSON.stringify(output);
  }

  function safeLogEntry(entry) {
    if (!isPlainObject(entry) || entry.schema !== LOG_SCHEMA) return null;
    const ts = Date.parse(entry.ts);
    if (!Number.isFinite(ts) || ts < Date.now() - 7 * 86400000 || ts > Date.now()) return null;
    let detail = {};
    try { detail = JSON.parse(entry.detail); } catch (_error) { /* discard */ }
    return { schema: LOG_SCHEMA, ts: new Date(ts).toISOString(), level: LOG_LEVELS.includes(entry.level) ? entry.level : "info", message: safeLogMessage(entry.message), detail: safeLogDetail(detail) };
  }

  function hasExtensionStorage() {
    return typeof GM_getValue === "function" && typeof GM_setValue === "function" && typeof GM_deleteValue === "function";
  }

  function requireExtensionStorage() {
    if (!hasExtensionStorage()) throw new Error("Tampermonkey storage required.");
  }

  function readStoredSettings() {
    requireExtensionStorage();
    const settings = GM_getValue(SETTINGS_KEY);
    if (settings === undefined) return null;
    if (!isPlainObject(settings)) throw new Error("Invalid stored settings.");
    return settings;
  }

  function saveStoredSettings(settings) {
    requireExtensionStorage();
    GM_setValue(SETTINGS_KEY, settings);
  }

  function readSettings() {
    try {
      const raw = readStoredSettings();
      const settings = normalizeSettings(raw);
      if (raw?.runtime?.startAt && !/(Z|[+-]\d{2}:\d{2})$/.test(raw.runtime.startAt)) {
        console.warn("[160Grab] Naive startAt uses schedule.timezone; migrated to offset ISO.");
      }
      if (raw && (raw.settingsVersion !== 5 || raw.runtime?.startAt !== settings.runtime.startAt)) saveStoredSettings(settings);
      return settings;
    } catch (error) {
      if (hasExtensionStorage()) console.error("[160Grab error] Failed to load stored settings; automatic start blocked.");
      return normalizeSettings({runtime:{startBlocked:true},booking:{submitMode:"manual_confirm"}});
    }
  }

  function writeSettings(settings) {
    const normalized = normalizeSettings(settings);
    saveStoredSettings(normalized);
    return normalized;
  }

  function resetSettings() {
    requireExtensionStorage();
    GM_deleteValue(SETTINGS_KEY);
    return normalizeSettings(readStoredSettings());
  }

  const JOURNAL_KEY = "grab160.submissionJournal.v1";
  const POLICY_VERSION = "submit-v1";
  const UNRESOLVED = new Set(["SUBMITTING", "OUTCOME_UNKNOWN"]);
  const TERMINAL = new Set(["CONFIRMED_SUCCESS", "CONFIRMED_NO_EFFECT"]);

  function randomRef(bytes = 16) {
    return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
  }

  function validateJournal(journal) {
    const keys = (value, expected) => isPlainObject(value) && Object.keys(value).sort().join() === expected.sort().join();
    if (!keys(journal, ["version", "salt", "attempts", "consents", "audit"]) || journal.version !== 1 ||
        !/^[a-f0-9]{64}$/.test(journal.salt) || !Array.isArray(journal.attempts) || !Array.isArray(journal.consents) || !Array.isArray(journal.audit)) throw new Error("storage");
    const attemptIds = new Set();
    for (const r of journal.attempts) {
      if (!keys(r, ["attempt_id", "booking_ref", "state", "created_at", "updated_at", "evidence_type", "failure_class", "human_action_required"]) ||
          typeof r.attempt_id !== "string" || !/^[a-f0-9]{32}$/.test(r.attempt_id) ||
          attemptIds.has(r.attempt_id) || !/^[a-f0-9]{64}$/.test(r.booking_ref) ||
          !(UNRESOLVED.has(r.state) || TERMINAL.has(r.state)) ||
          !Number.isFinite(Date.parse(r.created_at)) || !Number.isFinite(Date.parse(r.updated_at)) ||
          !["none", "matched_business", "human_verified"].includes(r.evidence_type) ||
          ![null, "post_submit", "business_rejected", "interrupted"].includes(r.failure_class) || typeof r.human_action_required !== "boolean" || r.human_action_required !== UNRESOLVED.has(r.state) || TERMINAL.has(r.state) !== (r.evidence_type !== "none")) throw new Error("storage");
      attemptIds.add(r.attempt_id);
    }
    for (const r of journal.consents) {
      if (!keys(r, ["binding_ref", "policy_version"]) || !/^[a-f0-9]{64}$/.test(r.binding_ref) || !["submit-v0", POLICY_VERSION].includes(r.policy_version)) throw new Error("storage");
    }
    for (const r of journal.audit) {
      if (!keys(r, ["attempt_id", "state", "at"]) || !/^[a-f0-9]{32}$/.test(r.attempt_id) || !TERMINAL.has(r.state) || !Number.isFinite(Date.parse(r.at))) throw new Error("storage");
    }
  }

  function writeJournal(journal) {
    if (!journalWriteActive) throw new Error("journal lock required");
    validateJournal(journal);
    const raw = JSON.stringify(journal);
    if (!globalThis.localStorage) throw new Error("storage");
    // One synchronous atomic storage item, with read-back; never fall back to a
    // different namespace or silently create a fresh journal after an error.
    localStorage.setItem(JOURNAL_KEY, raw);
    if (localStorage.getItem(JOURNAL_KEY) !== raw) throw new Error("storage");
  }

  let legacyPendingRecord = null;
  let legacyMigrationQueued = false;

  function readJournal() {
    if (!globalThis.localStorage) throw new Error("storage");
    const raw = localStorage.getItem(JOURNAL_KEY);
    const journal = raw === null
      ? { version: 1, salt: randomRef(32), attempts: [], consents: [], audit: [] }
      : JSON.parse(raw);
    validateJournal(journal);
    const legacyRaw = globalThis.sessionStorage?.getItem(STATE_KEY);
    const legacy = legacyRaw ? JSON.parse(legacyRaw) : null;
    if (!legacyPendingRecord && legacy?.submittingBooking && journal.attempts.length === 0) {
      const now = new Date().toISOString();
      legacyPendingRecord = { attempt_id: randomRef(), booking_ref: randomRef(32), state: "OUTCOME_UNKNOWN", created_at: now, updated_at: now, evidence_type: "none", failure_class: "interrupted", human_action_required: true };
    }
    let migrated = false;
    if (legacyPendingRecord && !journal.attempts.some(r => UNRESOLVED.has(r.state))) {
      journal.attempts.push(legacyPendingRecord);
      migrated = true;
    }
    if (journalWriteActive) {
      if (raw === null || migrated) writeJournal(journal);
      legacyPendingRecord = null;
    } else if (legacyPendingRecord && !legacyMigrationQueued) {
      // A blocked legacy controller will never run. Queue its migration now,
      // ahead of any later controller's journal initialization/begin request.
      legacyMigrationQueued = true;
      void withJournalLock(() => readJournal()).catch(() => {
        // Keep the local blocker and legacy session marker on storage failure.
      }).finally(() => { legacyMigrationQueued = false; });
    }
    return journal;
  }

  function submissionBlocked() {
    try { return readJournal().attempts.some((r) => UNRESOLVED.has(r.state)); }
    catch (_error) { return true; }
  }

  async function journalReference(parts) {
    const journal = readJournal();
    const salt = Uint8Array.from(journal.salt.match(/../g), (v) => parseInt(v, 16));
    const key = await crypto.subtle.importKey("raw", salt, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const digest = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(JSON.stringify(parts)));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  }

  async function beginAttempt(parts, guard = () => true) {
    return withJournalLock(() => beginAttemptOwned(parts, guard));
  }

  async function beginAttemptOwned(parts, guard) {
    const bookingRef = await journalReference(parts);
    const journal = readJournal();
    if (!guard()) throw new Error("cancelled");
    if (journal.attempts.some((r) => UNRESOLVED.has(r.state) || r.booking_ref === bookingRef)) throw new Error("blocked");
    const now = new Date().toISOString();
    const record = { attempt_id: randomRef(), booking_ref: bookingRef, state: "SUBMITTING", created_at: now, updated_at: now, evidence_type: "none", failure_class: null, human_action_required: true };
    journal.attempts.push(record);
    writeJournal(journal);
    return record;
  }

  async function finishAttempt(attemptId, outcome, human = false) {
    return withJournalLock(() => finishAttemptOwned(attemptId, outcome, human));
  }

  function finishAttemptOwned(attemptId, outcome, human = false) {
    if (!(TERMINAL.has(outcome) || outcome === "OUTCOME_UNKNOWN")) throw new Error("storage");
    const journal = readJournal();
    const record = journal.attempts.find((r) => r.attempt_id === attemptId);
    if (!record || !UNRESOLVED.has(record.state)) throw new Error("storage");
    Object.assign(record, { state: outcome, updated_at: new Date().toISOString(), evidence_type: human ? "human_verified" : TERMINAL.has(outcome) ? "matched_business" : "none", failure_class: outcome === "OUTCOME_UNKNOWN" ? "post_submit" : outcome === "CONFIRMED_NO_EFFECT" ? "business_rejected" : null, human_action_required: outcome === "OUTCOME_UNKNOWN" });
    if (human) journal.audit.push({ attempt_id: attemptId, state: outcome, at: new Date().toISOString() });
    writeJournal(journal);
  }

  async function resolvePending(booked, attemptId) {
    if (!hasExtensionStorage()) return false;
    try {
      const pending = readJournal().attempts.filter(r => UNRESOLVED.has(r.state));
      const record = attemptId === undefined && pending.length === 1
        ? pending[0] : pending.find(r => r.attempt_id === attemptId);
      if (!record) {
        if (attemptId !== undefined) refreshPanel();
        return false;
      }
      const created = new Date(record.created_at).toLocaleString("zh-CN");
      if (!globalThis.confirm(`已在原站核对 ${created} 的这笔提交？\n记录 ${record.attempt_id}\n登记为「${booked ? "已预约" : "未预约"}」。`)) return false;
      // A live controller may still click or record evidence after a durable begin.
      const resolved = await navigator.locks.request(LEADER_LOCK, { ifAvailable: true }, lock => {
        if (!lock) {
          globalThis.alert("当前仍有预约操作在运行。请等待它结束，再核对原站记录。");
          return false;
        }
        return withJournalLock(() => {
          // A different tab may have resolved the displayed ID during confirmation.
          if (!readJournal().attempts.some(r => r.attempt_id === record.attempt_id && UNRESOLVED.has(r.state))) return false;
          finishAttemptOwned(record.attempt_id, booked ? "CONFIRMED_SUCCESS" : "CONFIRMED_NO_EFFECT", true);
          return true;
        });
      });
      if (resolved) stopRun();
      else refreshPanel();
      return resolved;
    } catch (_) {
      stopRun("Submission outcome unknown; verify original site records.");
      return false;
    }
  }

  let consentRunNonce = null;
  let consentDenied = false;
  let activeConsentBinding = null;

  async function ensureSubmissionConsent(target, memberSelection, options = {}) {
    return withJournalLock(() => ensureSubmissionConsentOwned(target, memberSelection, options));
  }

  async function ensureSubmissionConsentOwned(target, memberSelection, { accountRef = null, interactive = false } = {}) {
    if (consentDenied || submissionBlocked()) return false;
    if (!isCompleteTarget(target) || !memberSelection.memberId) return false;
    consentRunNonce ??= randomRef();
    const bindingRef = await journalReference([accountRef || consentRunNonce, memberSelection.memberId, target.unitId, target.depId, target.doctorId, POLICY_VERSION]);
    const journal = readJournal();
    if (journal.consents.some((c) => c.binding_ref === bindingRef && c.policy_version === POLICY_VERSION)) {
      activeConsentBinding = bindingRef;
      return true;
    }
    if (!interactive || typeof globalThis.confirm !== "function") return false;
    const accepted = globalThis.confirm(
      `医生目标：${target.unitId}/${target.depId}/${target.doctorId}；就诊人：${memberSelection.memberId}。\n` +
      "自动模式会点击最终预约提交；未知结果必须在原站核对预约记录。\n" +
      "禁止与 Python、其他浏览器或多机器混跑同一目标。\n" +
      "此授权不替代站点协议、验证码或支付确认。\n" +
      (accountRef ? "授权保存于本机。" : "账号不能可靠区分，授权仅本次页面运行有效，刷新/重启需再确认。")
    );
    if (!accepted) {
      consentDenied = true;
      const settings = readSettings();
      settings.booking.submitMode = "manual_confirm";
      writeSettings(settings);
      return false;
    }
    if (submissionBlocked()) return false;
    const latest = readJournal();
    latest.consents.push({ binding_ref: bindingRef, policy_version: POLICY_VERSION });
    writeJournal(latest);
    activeConsentBinding = bindingRef;
    return true;
  }

  function consentStillValid() {
    if (consentDenied || !activeConsentBinding || submissionBlocked()) return false;
    return readJournal().consents.some((c) => c.binding_ref === activeConsentBinding && c.policy_version === POLICY_VERSION);
  }

  async function revokeConsent() {
    return withJournalLock(() => revokeConsentOwned()).catch(() => pauseForLeaderLoss());
  }

  function revokeConsentOwned() {
    const journal = readJournal();
    journal.consents = [];
    writeJournal(journal);
    consentRunNonce = null;
    activeConsentBinding = null;
    consentDenied = true;
    stopRun();
    renderPanel();
  }

  const LEADER_LOCK = "grab160.automation.origin.v1";
  const JOURNAL_LOCK = "grab160.journal.origin.v1";
  const LEADER_TTL_MS = 30000;
  let browserLeader = null;
  const readCancellations = new Set();
  let readMonotonicDeadline = null;
  let journalWriteActive = false;
  const leaderNow = () => globalThis.performance.now();

  function ownsBrowserLeader(owner = browserLeader) {
    return Boolean(owner && owner === browserLeader && owner.valid &&
      leaderNow() < owner.deadline && document.visibilityState !== "hidden");
  }

  function releaseBrowserLeader() {
    const owner = browserLeader;
    if (!owner) return;
    for (const cancel of [...readCancellations]) cancel();
    owner.valid = false; // Fence the old continuation before releasing the Web Lock.
    browserLeader = null;
    owner.release();
  }

  function pauseForLeaderLoss() {
    stopRun("Automatic operation paused; leader unavailable. Continue manually.");
  }

  async function withJournalLock(work) {
    requireExtensionStorage();
    if (!globalThis.navigator?.locks?.request) throw new Error("leader unavailable");
    return navigator.locks.request(JOURNAL_LOCK, async () => {
      journalWriteActive = true;
      try { return await work(); }
      finally { journalWriteActive = false; }
    });
  }

  async function withBrowserLeader(work, { reuse = false } = {}) {
    if (!hasExtensionStorage()) return "AWAITING_MANUAL_CONFIRMATION";
    if (reuse && ownsBrowserLeader()) return work(browserLeader);
    if (browserLeader || !globalThis.navigator?.locks?.request || document.visibilityState === "hidden") {
      pauseForLeaderLoss();
      return "AWAITING_MANUAL_CONFIRMATION";
    }
    try {
      return await navigator.locks.request(LEADER_LOCK, { ifAvailable: true }, async (lock) => {
        if (!lock) { pauseForLeaderLoss(); return "AWAITING_MANUAL_CONFIRMATION"; }
        let release;
        const released = new Promise((resolve) => { release = resolve; });
        const owner = { nonce: randomRef(), valid: true, deadline: leaderNow() + LEADER_TTL_MS, release };
        browserLeader = owner;
        let timer;
        const renew = () => {
          if (!ownsBrowserLeader(owner)) { pauseForLeaderLoss(); return; }
          owner.deadline = leaderNow() + LEADER_TTL_MS;
          timer = setTimeout(renew, 5000);
        };
        timer = setTimeout(renew, 5000);
        try {
          // Initialize/migrate the journal only while holding its atomic mutex.
          try { await withJournalLock(() => readJournal()); }
          catch (_error) {
            stopRun("Submission outcome unknown; verify original site records.");
            return "OUTCOME_UNKNOWN";
          }
          if (!ownsBrowserLeader(owner)) return "AWAITING_MANUAL_CONFIRMATION";
          return await Promise.race([
            Promise.resolve().then(() => work(owner)),
            released.then(() => submissionBlocked() ? "OUTCOME_UNKNOWN" : "AWAITING_MANUAL_CONFIRMATION"),
          ]);
        } finally {
          clearTimeout(timer);
          for (const cancel of [...readCancellations]) cancel();
          owner.valid = false;
          if (browserLeader === owner) browserLeader = null;
        }
      });
    } catch (_error) {
      pauseForLeaderLoss();
      return submissionBlocked() ? "OUTCOME_UNKNOWN" : "AWAITING_MANUAL_CONFIRMATION";
    }
  }

  globalThis.addEventListener?.("pagehide", () => {
    // Keep sessionStorage's navigation handoff, but fence this document (also BFCache).
    activeControllerId = null;
    releaseBrowserLeader();
  });
  document.addEventListener?.("visibilitychange", () => {
    if (document.visibilityState === "hidden" && browserLeader) pauseForLeaderLoss();
  });

  function defaultState() {
    return {
      version: 2,
      running: false,
      controllerId: null,
      activeView: "main",
      pollAttempt: 0,
      preSubmitFailures: 0,
      lastTarget: null,
      pendingBooking: null,
      submittingBooking: null,
      submitAttempts: {},
      sessionRecoveryAttempts: 0,
      readFailures: 0,
      readRateLimits: 0,
      readNotBeforeAt: 0,
      sessionState: "UNKNOWN",
      lastKeepAliveAt: 0,
      summary: null,
      logs: [],
    };
  }

  function readState() {
    try {
      const raw = globalThis.sessionStorage?.getItem(STATE_KEY);
      const state = raw ? { ...defaultState(), ...JSON.parse(raw) } : defaultState();
      if (!hasExtensionStorage()) {
        state.running = false;
        state.controllerId = null;
        state.pendingBooking = null;
        state.interactiveConsent = false;
      }
      const blocked = submissionBlocked();
      let latest = null;
      try { latest = readJournal().attempts.at(-1); } catch (_error) { /* fail closed */ }
      state.outcome = blocked ? "OUTCOME_UNKNOWN" : UNRESOLVED.has(state.outcome) ? latest?.state ?? "DISCOVERED" : state.outcome ?? latest?.state ?? "DISCOVERED";
      if (blocked) { state.running = false; state.submittingBooking = { state: "OUTCOME_UNKNOWN" }; }
      else { state.submittingBooking = null; }
      state.logs = Array.isArray(state.logs) ? state.logs.map(safeLogEntry).filter(Boolean) : [];
      state.summary = safeLogEntry(state.summary);
      // Persist the migration immediately, even when no new log is appended.
      globalThis.sessionStorage?.setItem(STATE_KEY, JSON.stringify(state));
      return state;
    } catch (_error) {
      return defaultState();
    }
  }

  function writeState(state) {
    const next = {
      ...defaultState(),
      ...state,
      submitAttempts: { ...(state.submitAttempts ?? {}) },
      logs: Array.isArray(state.logs) ? state.logs.map(safeLogEntry).filter(Boolean) : [],
      summary: safeLogEntry(state.summary),
    };
    globalThis.sessionStorage?.setItem(STATE_KEY, JSON.stringify(next));
    return next;
  }

  function patchState(mutator) {
    return writeState(mutator(readState()));
  }

  function resetRuntimeState() {
    activeControllerId = null;
    releaseBrowserLeader();
    const state = readState();
    writeState({
      ...defaultState(),
      activeView: state.activeView,
      readFailures: state.readFailures,
      readRateLimits: state.readRateLimits,
      readNotBeforeAt: state.readNotBeforeAt,
      sessionRecoveryAttempts: state.sessionRecoveryAttempts,
      submittingBooking: submissionBlocked() ? { state: "OUTCOME_UNKNOWN" } : null,
    });
    renderPanel();
  }

  function setActiveView(view) {
    patchState((state) => ({ ...state, activeView: view }));
    renderPanel();
  }

  function makeControllerId(kind) {
    return `${kind}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
  }

  function isControllerActive(controllerId) {
    if (!ownsBrowserLeader() || submissionBlocked()) return false;
    const state = readState();
    return Boolean(controllerId && state.running && state.controllerId === controllerId);
  }

  function claimPageController(kind) {
    if (submissionBlocked()) return null;
    const state = readState();
    if (!state.running) {
      return null;
    }
    if (activeControllerId && state.controllerId === activeControllerId) {
      appendLog("debug", "Controller is already active; not starting another loop.", {
        controllerId: activeControllerId,
      });
      return null;
    }
    const controllerId = makeControllerId(kind);
    activeControllerId = controllerId;
    patchState((next) => ({ ...next, controllerId }));
    return controllerId;
  }

  function prepareManualControllerStart(kind) {
    if (!hasExtensionStorage() || submissionBlocked()) return null;
    consentRunNonce = null;
    activeConsentBinding = null;
    consentDenied = false;
    const controllerId = makeControllerId(kind);
    activeControllerId = controllerId;
    manualStartControllerId = controllerId;
    patchState((next) => ({
      ...next,
      running: true,
      outcome: "DISCOVERED",
      interactiveConsent: true,
      preSubmitFailures: 0,
      controllerId,
      pollAttempt: 0,
      pendingBooking: null,
      submittingBooking: null,
    }));
    return controllerId;
  }

  function logRank(level) {
    return LOG_LEVELS.indexOf(level);
  }

  function shouldLog(level, settings = readSettings()) {
    return logRank(level) >= logRank(settings.logging.level);
  }

  function appendLog(level, message, detail = "") {
    const settings = readSettings();
    const entry = {
      schema: LOG_SCHEMA,
      ts: new Date().toISOString(),
      level: LOG_LEVELS.includes(level) ? level : "info",
      message: safeLogMessage(message),
      detail: safeLogDetail(detail),
    };
    if (shouldLog(entry.level, settings)) {
      const method = entry.level === "error" ? "error" : entry.level === "warn" ? "warn" : "log";
      console[method](`[160Grab ${entry.level}] ${entry.message}`, entry.detail);
    }
    patchState((state) => ({
      ...state,
      logs: [...(state.logs ?? []), entry].slice(-settings.logging.maxEntries),
      summary: entry,
    }));
    return entry;
  }

  function statusClassName(summary) {
    return summary?.level === "error"
      ? "grab160-status-error"
      : summary?.level === "warn"
        ? "grab160-status-warn"
        : "grab160-status-success";
  }

  function panelPhase(state = readState(), summary = state.summary) {
    if (state.outcome === "OUTCOME_UNKNOWN") return "error";
    const message = compactText(summary?.message).toLowerCase();
    if (
      summary?.level === "error" ||
      message.includes("failed") ||
      message.includes("cannot") ||
      message.includes("invalid")
    ) {
      return "error";
    }
    if (message.includes("rate limiting") || message.includes("returning to doctor page")) {
      return "cooldown";
    }
    if (state.submittingBooking || message.includes("submitted booking")) {
      return "submit";
    }
    if (
      state.pendingBooking ||
      message.includes("matched slot") ||
      message.includes("booking form prepared")
    ) {
      return "hit";
    }
    return state.running ? "polling" : "idle";
  }

  function panelPhaseLabel(phase) {
    return (
      {
        idle: "待命",
        polling: "轮询",
        hit: "命中",
        submit: "提交",
        cooldown: "冷却",
        error: "异常",
      }[phase] ?? "待命"
    );
  }

  function formatPanelDetail(detail) {
    if (detail === null || detail === undefined || detail === "") {
      return "";
    }
    if (typeof detail === "string") {
      return compactText(detail);
    }
    try {
      return compactText(JSON.stringify(detail));
    } catch (_error) {
      return compactText(detail);
    }
  }

  function panelDoctorText(state = readState()) {
    const target = state.lastTarget ?? parseDoctorPageUrl(location.href) ?? {};
    if (isResolvedTarget(target)) {
      return "已识别";
    }
    if (isCompleteTarget(target) || target.doctorId) {
      return "待补全";
    }
    return "待识别";
  }

  const OUTCOME_LABELS = {
    DISCOVERED: "尚未提交",
    PREPARED: "表单就绪",
    AWAITING_MANUAL_CONFIRMATION: "等待人工",
    SUBMITTING: "提交中",
    CONFIRMED_SUCCESS: "已预约",
    CONFIRMED_NO_EFFECT: "未预约",
    OUTCOME_UNKNOWN: "待核对",
  };

  function updatePanelStatus(body, state, settings) {
    const summary = state.summary;
    const phase = panelPhase(state, summary);
    const phaseLabel = body.querySelector("[data-panel-phase-label]");
    if (phaseLabel) {
      phaseLabel.textContent = panelPhaseLabel(phase);
    }
    const message = body.querySelector("[data-panel-summary-message]");
    if (message) {
      message.classList.remove(
        "grab160-status-error",
        "grab160-status-warn",
        "grab160-status-success",
      );
      const showPending = state.outcome === "OUTCOME_UNKNOWN" && (state.activeView !== "settings" || !summary);
      message.classList.add(showPending ? "grab160-status-warn" : statusClassName(summary));
      if (showPending) {
        message.textContent = PANEL_MESSAGES["Submission outcome unknown; verify original site records."];
      } else if (!hasExtensionStorage()) {
        message.textContent = "仅供查看";
      } else {
        message.textContent = PANEL_MESSAGES[summary?.message] ??
          (settings.runtime.startBlocked ? PANEL_MESSAGES["Saved settings require manual correction."] : "准备就绪");
      }
    }
    const detail = body.querySelector("[data-panel-summary-detail]");
    if (detail) {
      detail.textContent = summary?.detail === "{}" ? "" : formatPanelDetail(summary?.detail);
    }
    const running = body.querySelector("[data-panel-running]");
    if (running) {
      running.textContent = Object.hasOwn(OUTCOME_LABELS, state.outcome) ? OUTCOME_LABELS[state.outcome] : "待确认";
    }
    const autoSubmit = body.querySelector("[data-panel-auto-submit]");
    if (autoSubmit) {
      autoSubmit.textContent = settings.booking.autoSubmit ? "授权后提交" : "人工提交";
      autoSubmit.classList.toggle("grab160-danger-text", settings.booking.autoSubmit);
    }
    const attempts = body.querySelector("[data-panel-attempts]");
    if (attempts) {
      attempts.textContent = Number.isSafeInteger(state.pollAttempt) ? String(state.pollAttempt) : "—";
    }
    const recoveryAttempts = body.querySelector("[data-panel-recovery-attempts]");
    if (recoveryAttempts) {
      recoveryAttempts.textContent = Number.isSafeInteger(state.sessionRecoveryAttempts)
        ? `${state.sessionRecoveryAttempts} / ${settings.session.recoveryMaxAttempts}` : "—";
    }
    const target = body.querySelector("[data-panel-target]");
    if (target) {
      target.textContent = panelDoctorText(state);
    }
    const startButton = body.querySelector('[data-action="start"]');
    if (startButton) {
      startButton.textContent = state.running ? "重新开始" : "开始";
      startButton.disabled = !hasExtensionStorage() || settings.runtime.startBlocked || state.outcome === "OUTCOME_UNKNOWN";
    }
  }

  function refreshPanel({ force = false } = {}) {
    const state = readState();
    const panel = document.getElementById(PANEL_ID);
    if (
      !force &&
      state.activeView === "settings" &&
      panel?.querySelector("[data-settings-view]")
    ) {
      updatePanelStatus(panel.querySelector(".grab160-body"), state, readSettings());
      return;
    }
    renderPanel();
  }

  function setSummary(level, message, detail = "", options = {}) {
    appendLog(level, message, detail);
    refreshPanel(options);
  }

  function parseDoctorPageUrl(rawUrl) {
    let url;
    try {
      url = new URL(rawUrl, location.origin);
    } catch (_error) {
      return null;
    }
    const fullMatch = url.pathname.match(
      /^\/doctors\/index\/unit_id-([^/]+)\/dep_id-([^/]+)\/docid-([^/.]+)\.html$/,
    );
    if (fullMatch) {
      return {
        unitId: compactText(fullMatch[1]),
        depId: compactText(fullMatch[2]),
        doctorId: compactText(fullMatch[3]),
        sourceUrl: `${url.origin}${url.pathname}`,
        needsResolution: compactText(fullMatch[2]) === "0",
      };
    }
    const docOnlyMatch = url.pathname.match(/^\/doctors\/index\/docid-([^/.]+)\.html$/);
    if (docOnlyMatch) {
      return {
        unitId: null,
        depId: null,
        doctorId: compactText(docOnlyMatch[1]),
        sourceUrl: `${url.origin}${url.pathname}`,
        needsResolution: true,
      };
    }
    return null;
  }

  function parseBookingUrl(rawUrl) {
    let url;
    try {
      url = new URL(rawUrl, location.origin);
    } catch (_error) {
      return null;
    }
    const match = url.pathname.match(
      /^\/guahao\/ystep1\/uid-([^/]+)\/depid-([^/]+)\/schid-([^/.]+)\.html$/,
    );
    if (!match) {
      return null;
    }
    return {
      unitId: compactText(match[1]),
      depId: compactText(match[2]),
      scheduleId: compactText(match[3]),
      sourceUrl: `${url.origin}${url.pathname}`,
    };
  }

  function buildDoctorUrl(target) {
    return `https://www.91160.com/doctors/index/unit_id-${target.unitId}/dep_id-${target.depId}/docid-${target.doctorId}.html`;
  }

  function buildBookingUrl(target, scheduleId) {
    return `https://www.91160.com/guahao/ystep1/uid-${target.unitId}/depid-${target.depId}/schid-${scheduleId}.html`;
  }

  function isCompleteTarget(target) {
    return Boolean(target?.unitId && target?.depId && target?.doctorId);
  }

  function isResolvedTarget(target) {
    return isCompleteTarget(target) && compactText(target.depId) !== "0";
  }

  function areTargetsCompatible(expected, actual) {
    if (!expected || !actual) {
      return true;
    }
    for (const key of ["unitId", "depId", "doctorId"]) {
      if (expected[key] && actual[key] && expected[key] !== actual[key]) {
        return false;
      }
    }
    return true;
  }

  function normalizeTargetConfig(target) {
    const normalized = {
      unitId: normalizeOptionalValue(target?.unitId),
      depId: normalizeOptionalValue(target?.depId),
      doctorId: normalizeOptionalValue(target?.doctorId),
    };
    return normalized.unitId || normalized.depId || normalized.doctorId
      ? normalized
      : null;
  }

  function targetFromAttrs(attrs) {
    if (!attrs) {
      return null;
    }
    const target = {
      unitId: normalizeOptionalValue(attrs.unit_id ?? attrs.unitId ?? attrs["data-unit-id"]),
      depId: normalizeOptionalValue(attrs.dep_id ?? attrs.depId ?? attrs["data-dept-id"]),
      doctorId: normalizeOptionalValue(
        attrs.doctor_id ?? attrs.doctorId ?? attrs.docid ?? attrs.docId,
      ),
    };
    return isCompleteTarget(target) || target.doctorId ? target : null;
  }

  function targetFromScheduleRowId(rowId, unitIdFallback) {
    const match = compactText(rowId).match(/^([^_]+)_([^_]+)_(am|pm|em)$/i);
    if (!match) {
      return null;
    }
    return {
      unitId: normalizeOptionalValue(unitIdFallback),
      depId: normalizeOptionalValue(match[1]),
      doctorId: normalizeOptionalValue(match[2]),
    };
  }

  function snapshotCurrentDoctorPage(doc = document, href = location.href) {
    const addMark = doc.querySelector("#addMark, .focus_btn");
    const collectHrefs = (selector) =>
      Array.from(doc.querySelectorAll(selector))
        .map((element) => compactText(element.getAttribute("href")))
        .filter(Boolean);
    const addMarkAttrs = addMark
      ? Array.from(addMark.attributes).reduce((accumulator, attribute) => {
          accumulator[attribute.name] = attribute.value;
          return accumulator;
        }, {})
      : null;
    return {
      href,
      addMarkAttrs,
      doctorLinks: collectHrefs('a[href*="/doctors/index/unit_id-"][href*="/docid-"]'),
      bookingLinks: collectHrefs('a[href*="/guahao/ystep1/uid-"]'),
      scheduleRowIds: Array.from(doc.querySelectorAll("li.liClassData[id]"))
        .map((element) => compactText(element.id))
        .filter(Boolean),
    };
  }

  function resolveTargetFromSnapshot(snapshot, configuredTarget) {
    const normalizedConfig = normalizeTargetConfig(configuredTarget);
    const candidates = [];
    const urlTarget = parseDoctorPageUrl(snapshot?.href ?? "");
    const attrTarget = targetFromAttrs(snapshot?.addMarkAttrs);
    if (urlTarget) {
      candidates.push({ source: "url", target: urlTarget });
    }
    if (attrTarget) {
      candidates.push({ source: "addMark", target: attrTarget });
    }
    for (const href of snapshot?.doctorLinks ?? []) {
      const target = parseDoctorPageUrl(href);
      if (target) {
        candidates.push({ source: "doctor-link", target });
      }
    }
    for (const href of snapshot?.bookingLinks ?? []) {
      const bookingTarget = parseBookingUrl(href);
      if (bookingTarget) {
        candidates.push({
          source: "booking-link",
          target: {
            unitId: bookingTarget.unitId,
            depId: bookingTarget.depId,
            doctorId:
              normalizedConfig?.doctorId ??
              attrTarget?.doctorId ??
              urlTarget?.doctorId ??
              null,
          },
        });
      }
    }
    const unitIdFallback =
      attrTarget?.unitId ?? normalizedConfig?.unitId ?? urlTarget?.unitId ?? null;
    for (const rowId of snapshot?.scheduleRowIds ?? []) {
      const target = targetFromScheduleRowId(rowId, unitIdFallback);
      if (target) {
        candidates.push({ source: "schedule-row", target });
      }
    }

    const compatible = candidates.filter((candidate) =>
      areTargetsCompatible(normalizedConfig, candidate.target),
    );
    const winner =
      compatible.find((candidate) => isResolvedTarget(candidate.target)) ??
      compatible.find((candidate) => isCompleteTarget(candidate.target)) ??
      compatible[0];
    const merged = {
      unitId: normalizedConfig?.unitId ?? winner?.target?.unitId ?? null,
      depId: normalizedConfig?.depId ?? winner?.target?.depId ?? null,
      doctorId: normalizedConfig?.doctorId ?? winner?.target?.doctorId ?? null,
    };
    if (!merged.doctorId) {
      return { ok: false, reason: "Could not resolve doctor_id from page." };
    }
    if (!merged.unitId || !merged.depId || merged.depId === "0") {
      return { ok: false, reason: "Could not resolve full unit_id/dep_id from page." };
    }
    return { ok: true, target: merged, source: winner?.source ?? "config" };
  }

  function parseTimeToMinutes(value) {
    const match = compactText(value).match(/^(\d{1,2}):(\d{2})$/);
    if (!match) {
      return null;
    }
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      return null;
    }
    return hour * 60 + minute;
  }

  function parseTimeRange(value) {
    const text = compactText(value);
    if (!text.includes("-")) {
      return null;
    }
    const [startText, endText] = text.split("-", 2);
    const start = parseTimeToMinutes(startText);
    const end = parseTimeToMinutes(endText);
    return start !== null && end !== null && start < end ? [start, end] : null;
  }

  function rangesOverlap(slotStart, slotEnd, filterRange) {
    return slotStart < filterRange[1] && slotEnd > filterRange[0];
  }

  function slotMatchesHours(slot, hours) {
    if (!hours.length || !compactText(slot.timeRange)) {
      return true;
    }
    const slotRange = parseTimeRange(slot.timeRange);
    if (!slotRange) {
      return false;
    }
    return hours.some((hourFilter) => {
      const filterRange = parseTimeRange(hourFilter);
      return filterRange ? rangesOverlap(slotRange[0], slotRange[1], filterRange) : false;
    });
  }

  function mapPaibanStatus(yState) {
    const value = Number(yState);
    if (value === 1) return "available";
    if (value === 0) return "full";
    if (value === -1) return "expired";
    if (value === -2) return "stopped";
    if (value === -3) return "not_open";
    return "unavailable";
  }

  function walkScheduleTree(node, path = [], output = []) {
    if (!node || typeof node !== "object") {
      return output;
    }
    if (
      Object.prototype.hasOwnProperty.call(node, "schedule_id") &&
      Object.prototype.hasOwnProperty.call(node, "y_state")
    ) {
      output.push([path, node]);
      return output;
    }
    for (const [key, value] of Object.entries(node)) {
      walkScheduleTree(value, path.concat(String(key)), output);
    }
    return output;
  }

  function parseDoctorSchedulePayload(payload, target) {
    const schedules = payload?.data?.schedules;
    if (Array.isArray(schedules) && schedules.length > 0) {
      return schedules.map((item) => ({
        scheduleId: compactText(item.schedule_id),
        doctorId: compactText(item.doctor_id),
        weekday: Number(item.weekday ?? 0),
        dayPeriod: compactText(item.day_period).toLowerCase(),
        hospital: compactText(item.hospital),
        department: compactText(item.department),
        doctor: compactText(item.doctor),
        date: compactText(item.date),
        timeRange: compactText(item.time_range),
        status: compactText(item.status).toLowerCase(),
        unitId: compactText(item.unit_id),
        depId: compactText(item.dep_id),
        docId: compactText(item.doc_id),
      }));
    }
    if (!payload?.sch || !target) {
      return [];
    }
    const weekdayMap = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7 };
    const labels = payload.dates ?? {};
    return walkScheduleTree(payload.sch).map(([path, item]) => {
      const dateKey =
        [...path].reverse().find((part) => /^\d{4}-\d{2}-\d{2}$/.test(part)) ||
        compactText(item.to_date);
      const halfKey =
        [...path].reverse().find((part) => /_(am|pm|em)$/i.test(part)) || "";
      return {
        scheduleId: compactText(item.schedule_id),
        doctorId: compactText(item.doctor_id) || target.doctorId,
        weekday: weekdayMap[compactText(labels[dateKey])] ?? 0,
        dayPeriod:
          compactText(item.day_period).toLowerCase() ||
          compactText(halfKey.split("_").pop()).toLowerCase(),
        hospital: compactText(item.unit_name),
        department: compactText(item.schext_clinic_label || item.dep_name),
        doctor: compactText(item.doctor_name),
        date: compactText(item.to_date) || dateKey,
        timeRange: compactText(item.time_range || item.time_slot || item.time_desc),
        status: mapPaibanStatus(item.y_state),
        unitId: compactText(item.unit_id) || target.unitId,
        depId: compactText(item.dep_id) || target.depId,
        docId: compactText(item.doc_id || item.doctor_id) || target.doctorId,
      };
    });
  }

  function filterSlots(slots, target, filters) {
    return slots.filter((slot) => {
      if (target?.doctorId && compactText(slot.doctorId) !== compactText(target.doctorId)) {
        return false;
      }
      if (filters.weeks.length && !filters.weeks.includes(Number(slot.weekday))) {
        return false;
      }
      if (filters.days.length && !filters.days.includes(compactText(slot.dayPeriod))) {
        return false;
      }
      return slotMatchesHours(slot, filters.hours);
    });
  }

  function isBookableSlot(slot) {
    const status = compactText(slot.status).toLowerCase();
    return !status || ["available", "can_booking", "open", "normal"].includes(status);
  }

  function pickNextSlot(slots) {
    return slots.find(isBookableSlot) ?? null;
  }

  function iterTexts(payload, output = []) {
    if (typeof payload === "string") {
      output.push(payload);
    } else if (Array.isArray(payload)) {
      payload.forEach((item) => iterTexts(item, output));
    } else if (payload && typeof payload === "object") {
      Object.values(payload).forEach((value) => iterTexts(value, output));
    }
    return output;
  }

  function extractRateLimitMessage(payload) {
    for (const text of iterTexts(payload)) {
      const compact = compactText(text);
      if (RATE_LIMIT_PATTERNS.some((pattern) => compact.includes(pattern))) {
        return compact;
      }
    }
    return null;
  }

  function readCookieValue(name, cookieText = document.cookie) {
    const prefix = `${name}=`;
    for (const part of String(cookieText ?? "").split(";")) {
      const trimmed = part.trim();
      if (trimmed.startsWith(prefix)) {
        return trimmed.slice(prefix.length);
      }
    }
    return null;
  }

  function rememberUserKey(userKey, source) {
    const candidate = compactText(userKey);
    if (!candidate) {
      return null;
    }
    lastResolvedUserKey = candidate;
    lastResolvedUserKeySource = source;
    return candidate;
  }

  function resolveCurrentUserKey({ allowCached = true } = {}) {
    const candidates = [
      { source: "page-global", value: globalThis._user_key },
      { source: "unsafe-window", value: globalThis.unsafeWindow?._user_key },
      { source: "access_hash-cookie", value: readCookieValue("access_hash") },
    ];
    for (const candidate of candidates) {
      const value = compactText(candidate.value);
      if (value) {
        rememberUserKey(value, candidate.source);
        return { userKey: value, source: candidate.source };
      }
    }
    if (allowCached) {
      const cached = compactText(lastResolvedUserKey);
      if (cached) {
        return { userKey: cached, source: lastResolvedUserKeySource || "cached" };
      }
    }
    return { userKey: null, source: null };
  }

  function findCurrentUserKey(options) {
    return resolveCurrentUserKey(options).userKey;
  }

  function pickDelayMs(range) {
    const [min, max] = normalizeRange(range, [0, 0]);
    if (max <= min) {
      return min;
    }
    return Math.round(min + Math.random() * (max - min));
  }

  function sleepMs(delayMs) {
    return new Promise((resolve) => setTimeout(resolve, Math.max(0, delayMs)));
  }

  function buildUrlWithParams(url, params) {
    const requestUrl = new URL(url, location.origin);
    for (const [key, value] of Object.entries(params ?? {})) {
      requestUrl.searchParams.set(key, value);
    }
    return requestUrl.toString();
  }

  function readError(state, failureClass = "unknown", retryAfterMs = 0) {
    const error = new Error(`Read-only request: ${state} (${failureClass}).`);
    Object.assign(error, {sessionState: state, failureClass, retryAfterMs});
    return error;
  }

  function retryAfterMs(value, now = Date.now()) {
    if (value === null || value === undefined || value === "") return 0;
    const seconds = Number(value);
    const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
    return Number.isFinite(delay) ? Math.max(0, delay) : 0;
  }

  function classifySchedule(payload) {
    if (extractRateLimitMessage(payload)) return {state: "RATE_LIMITED", failureClass: "rate_limited"};
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return {state: "UNKNOWN", failureClass: "schema_drift"};
    if (String(payload.error_code ?? "") === "10021") return {state: "EXPIRED", failureClass: "session_expired"};
    if (String(payload.result_code ?? payload.code) !== "1") return {state: "UNKNOWN", failureClass: "unknown"};
    const schedules = payload.data?.schedules;
    if (payload.data && typeof payload.data === 'object' && 'schedules' in payload.data && 'sch' in payload) return {state: 'UNKNOWN', failureClass: 'schema_drift'};
    if (Array.isArray(schedules)) {
      if (schedules.every(item => item && typeof item.schedule_id === 'string' && item.schedule_id && typeof item.doctor_id === 'string' && item.doctor_id && Number.isInteger(item.weekday) && item.weekday >= 1 && item.weekday <= 7 && ['am','pm','em'].includes(item.day_period) && ['available','full','expired','stopped','not_open','unavailable'].includes(item.status))) return {state: "VALID"};
      return {state: "UNKNOWN", failureClass: "schema_drift"};
    }
    const treeValid = (node, depth = 0) => {
      if (!node || typeof node !== 'object' || Array.isArray(node) || depth > 16) return false;
      if ('schedule_id' in node || 'y_state' in node) return ['string','number'].includes(typeof node.schedule_id) && String(node.schedule_id).length > 0 && ((Number.isInteger(node.y_state) && [-3,-2,-1,0,1].includes(node.y_state)) || (typeof node.y_state === 'string' && ['-3','-2','-1','0','1'].includes(node.y_state)));
      return Object.values(node).every(child => treeValid(child, depth + 1));
    };
    if (treeValid(payload.sch) && (payload.dates === undefined || (payload.dates && typeof payload.dates === 'object' && !Array.isArray(payload.dates)))) return {state: "VALID"};
    return {state: "UNKNOWN", failureClass: "schema_drift"};
  }

  function readResponse(status, body, retryAfter = null, finalUrl = '', requestUrl = '') {
    const hint = retryAfterMs(retryAfter);
    if (status === 429) throw readError('RATE_LIMITED', 'rate_limited', hint);
    if (status === 0 || status >= 500 && status < 600) throw readError('TRANSIENT_FAILURE', 'network', hint);
    if (finalUrl) {
      const final = new URL(finalUrl);
      if (['www.91160.com','user.91160.com'].includes(final.hostname) && final.pathname === '/login.html') throw readError('EXPIRED', 'session_expired');
      if (requestUrl && final.pathname !== new URL(requestUrl).pathname) throw readError('UNKNOWN');
    }
    if (status < 200 || status >= 300) throw readError('UNKNOWN');
    if (body === null || body === undefined) throw readError('UNKNOWN', 'schema_drift');
    if (extractRateLimitMessage(body)) throw readError('RATE_LIMITED', 'rate_limited', hint);
    return body;
  }

  function parseJsonResponse(text, status, source, retryAfter = null, finalUrl = '', requestUrl = '') {
    let body = null;
    try { body = JSON.parse(text); } catch (_) { }
    return readResponse(status, body, retryAfter, finalUrl, requestUrl);
  }

  async function fetchJsonInsidePage(url, params, guard = () => true) {
    const pageWindow = globalThis.unsafeWindow || globalThis;
    if (!guard()) throw readError('CANCELLED');
    let timer, xhr, abort;
    const requestUrl = buildUrlWithParams(url, params);
    let cancel;
    const cancelled = new Promise((_, reject) => { cancel = () => {
      reject(readError('CANCELLED')); xhr?.abort?.(); abort?.abort();
    }; });
    readCancellations.add(cancel);
    try {
      const request = pageWindow.jQuery?.ajax ? new Promise((resolve, reject) => {
        xhr = pageWindow.jQuery.ajax({
          url, type: 'GET', data: params, dataType: 'json', timeout: 15000,
          success: (data, _, response) => {
            try { resolve(readResponse(response?.status || 200, data, response?.getResponseHeader?.('Retry-After'), response?.responseURL || '', url)); }
            catch (error) { reject(error); }
          },
          error: (response) => {
            try { readResponse(response?.status || 0, null, response?.getResponseHeader?.('Retry-After'), response?.responseURL || '', url); }
            catch (error) { reject(error); }
          },
        });
      }) : (async () => {
        const fetchImpl = pageWindow.fetch || globalThis.fetch;
        if (typeof fetchImpl !== 'function') throw readError('UNKNOWN');
        abort = typeof globalThis.AbortController === 'function' ? new globalThis.AbortController() : null;
        const response = await fetchImpl.call(pageWindow, requestUrl, {
          credentials: "omit", ...(abort ? {signal: abort.signal} : {}),
        });
        return parseJsonResponse(await response.text(), response.status, 'fetch', response.headers?.get?.('Retry-After'), response.url || '', url);
      })();
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => {
        reject(readError('TRANSIENT_FAILURE', 'timeout')); xhr?.abort?.(); abort?.abort();
      }, 15000); });
      const payload = await Promise.race([request, cancelled, timeout]);
      if (!guard()) throw readError('CANCELLED');
      return payload;
    } catch (error) {
      if (!guard()) throw readError('CANCELLED');
      if (error.sessionState) throw error;
      throw readError('TRANSIENT_FAILURE', 'network');
    } finally {
      clearTimeout(timer);
      readCancellations.delete(cancel);
    }
  }

  async function fetchDoctorSchedule(target, settings) {
    const owner = browserLeader;
    if (!ownsBrowserLeader(owner)) throw new Error("cancelled");
    const userKey = findCurrentUserKey();
    if (!userKey) {
      throw readError('UNKNOWN', 'missing_key');
    }
    return await fetchJsonInsidePage(
      "https://gate.91160.com/guahao/v1/pc/sch/doctor",
      {
        user_key: userKey,
        docid: target.doctorId,
        doc_id: target.doctorId,
        unit_id: target.unitId,
        dep_id: target.depId,
        date: settings.filters.startDate || scheduleDate(settings.schedule.timezone),
        days: "6",
      },
      () => ownsBrowserLeader(owner) && (!canaryLatched() || canaryAlive()),
    );
  }

  function appointmentKey(scheduleId, appointmentValue) {
    return `${compactText(scheduleId)}::${compactText(appointmentValue) || "<none>"}`;
  }

  function parseAppointmentOptions() {
    const container = document.querySelector("#delts") ?? document;
    return Array.from(container.querySelectorAll("li[val]"))
      .map((element) => ({
        value: compactText(element.getAttribute("val")),
        label: compactText(element.textContent),
        element,
      }))
      .filter((option) => option.value && option.label && formActionable(option.element));
  }

  function chooseAppointmentOption(options, filters) {
    if (!Array.isArray(options) || options.length === 0) {
      return null;
    }
    if (!filters.hours.length) {
      return options[0];
    }
    return (
      options.find((option) => {
        const optionRange = parseTimeRange(option.label);
        if (!optionRange) {
          return false;
        }
        return filters.hours.some((hourFilter) => {
          const filterRange = parseTimeRange(hourFilter);
          return filterRange
            ? rangesOverlap(optionRange[0], optionRange[1], filterRange)
            : false;
        });
      }) ?? null
    );
  }

  function parseBookingFormState(filters, fallbackScheduleId) {
    const scheduleInputs = Array.from(document.querySelectorAll('input[name="schedule_id"]'));
    const scheduleId = scheduleInputs.length === 1 ? compactText(scheduleInputs[0].value) : "";
    const appointmentOptions = parseAppointmentOptions();
    const appointment = chooseAppointmentOption(appointmentOptions, filters);
    let invalidReason = null;
    if (!scheduleId) {
      invalidReason = "missing_schedule_id";
    } else if (filters.hours.length && !appointment) {
      invalidReason = appointmentOptions.length
        ? "hour_filter_mismatch"
        : "no_appointment_options";
    }
    return {
      scheduleId,
      appointmentValue: appointment?.value ?? null,
      appointmentLabel: appointment?.label ?? null,
      appointmentOptions,
      isValid: invalidReason === null,
      invalidReason,
    };
  }

  // Private form snapshots/decisions: values never enter logs or the journal.
  const FORM_FIELDS = {
    card: '#hismemid, [name="hisMemId"], [name="hismemid"]',
    date: '#sch_date, [name="sch_date"]',
    disease_input: '#disease_input, [name="disease_input"]',
    disease_content: '#disease_content, [name="disease_content"]',
    'address.province': '#useraddress_province',
    'address.city': '#useraddress_city',
    'address.area': '#useraddress_area, select[name="addressId"]',
    'address.detail': '#useraddress_detail, input[name="address"]',
    accept: '#check_yuyue_rule, input[name="accept"][value="1"]',
  };
  const SUBMIT_SELECTOR = '#submitbtn, #submit_booking, #submitBooking, #suborder button[type="submit"], #suborder input[type="submit"]';

  function formActionable(node) {
    return Boolean(node && node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden' && !node.matches(':disabled') && !node.closest('[aria-disabled="true"]'));
  }

  function timeSelected(node) {
    return node.classList.contains('selected') || node.classList.contains('cur');
  }

  function scheduleRecordDates(raw, scheduleId) {
    try {
      const bytes = new TextEncoder().encode(raw);
      if (bytes.length > 1000000) return [];
      const decoder = new TextDecoder('utf-8', {fatal:true});
      let pos = 0, remaining = 10000;
      const expect = token => {
        for (const char of token) if (bytes[pos++] !== char.charCodeAt(0)) throw new Error('Malformed array');
      };
      const until = delimiter => {
        const start = pos;
        while (pos < bytes.length && bytes[pos] !== delimiter.charCodeAt(0)) pos++;
        if (pos === bytes.length) throw new Error('Malformed array');
        const value = decoder.decode(bytes.slice(start,pos)); pos++;
        return value;
      };
      const integer = text => {
        if (!/^-?\d+$/.test(text) || !Number.isSafeInteger(Number(text))) throw new Error('Invalid integer');
        return Number(text);
      };
      const read = (depth=0) => {
        if (depth > 32 || --remaining < 0) throw new Error('Array budget exceeded');
        const kind = String.fromCharCode(bytes[pos++]);
        if (kind === 'N') {expect(';'); return null;}
        expect(':');
        if (kind === 's') {
          const size = integer(until(':')); if (size < 0) throw new Error('Invalid string length');
          expect('"'); const value = decoder.decode(bytes.slice(pos,pos+size)); pos += size; expect('";'); return value;
        }
        if (kind === 'a') {
          const size = integer(until(':')); if (size < 0 || size > 10000) throw new Error('Invalid array length');
          expect('{'); const pairs = [];
          for (let i=0;i<size;i++) pairs.push([read(depth+1),read(depth+1)]);
          expect('}'); return pairs;
        }
        if (kind === 'i' || kind === 'b') return integer(until(';'));
        if (kind === 'd') {const number = Number(until(';')); if (!Number.isFinite(number)) throw new Error('Invalid number'); return number;}
        throw new Error('Unsupported serialized type');
      };
      const root = read();
      if (pos !== bytes.length || !Array.isArray(root)) return [];
      const records = root.filter(([k]) => String(k) === scheduleId).map(([,v]) => v);
      if (records.length !== 1 || !Array.isArray(records[0])) return [];
      const dates = [];
      const visit = pairs => pairs.forEach(([key,value]) => {
        if (key === 'to_date' && typeof value === 'string') dates.push(value);
        else if (Array.isArray(value)) visit(value);
      });
      visit(records[0]); return dates;
    } catch (_error) {return [];}
  }

  function readBookingSnapshot() {
    const all = selector => Array.from(document.querySelectorAll(selector));
    const snapshot = {version:1, schedule_ids:all('[name="schedule_id"]').map(n => n.value.trim()), members:[], hidden_members:[], times:[], dates:[], fields:{}, submit:all(SUBMIT_SELECTOR).map(formActionable), other_required:[]};
    snapshot.hidden_members = all('input[type="hidden"]').filter(n => ['member_id','memberId','mid','his_mem_id'].includes(n.name)).map(n => n.value.trim());
    all('input[type="radio"]').forEach((n, index) => {
      if (!['mid','member_id','memberid','his_mem_id'].includes(n.name.toLowerCase()) && !n.hasAttribute('data-member-id') && !n.hasAttribute('data-mid')) return;
      const container = n.closest('tr,li,label,.patient_item,.member_item,.person_item') || n.parentElement;
      snapshot.members.push({ids:[...new Set([n.value.trim(), n.getAttribute('data-member-id'), n.getAttribute('data-mid')].filter(Boolean))], label:compactText(container.textContent), index,
        actionable:formActionable(n), checked:n.checked,
        blocked:(n.getAttribute('isneedcustodian') === '1' && ['', '0'].includes(n.getAttribute('guardianid') || '')) ||
          n.getAttribute('need_check') === '1' || ['record_created','is_complete','is_info_complete'].some(k => n.getAttribute(k) === '0') ||
          /暂不能预约|审核中|认证|建档/.test((n.getAttribute('data-title') || '') + (n.title || '')),
        address:Object.fromEntries([['province','province_id'],['city','city_id'],['area','area_id'],['detail','address']].map(([k,a]) => [k,n.getAttribute(a) || '']))});
    });
    snapshot.times = all('#delts li[val]').map(n => ({value:n.getAttribute('val').trim(),label:compactText(n.textContent),actionable:formActionable(n),selected:timeSelected(n)}));
    const known = new Set();
    Object.entries(FORM_FIELDS).forEach(([key, selector]) => {
      const nodes = all(selector).filter(n => ['INPUT','SELECT','TEXTAREA'].includes(n.tagName));
      if (!nodes.length) return;
      snapshot.fields[key] = nodes.map(n => {
        known.add(n);
        return {value:n.value.trim(), checked:Boolean(n.checked), actionable:!n.matches(':disabled') && !n.readOnly && (formActionable(n) || n.type === 'hidden'), kind:n.tagName.toLowerCase(),
          options:Array.from(n.options || []).map(o => ({value:o.value,label:compactText(o.textContent),disabled:o.disabled || (o.parentElement.tagName === 'OPTGROUP' && o.parentElement.disabled)}))};
      });
    });
    snapshot.other_required = all('[required]').filter(n => !known.has(n) && !['schedule_id','member_id','memberId','mid','his_mem_id'].includes(n.name)).map(n => n.validity ? n.validity.valid : Boolean(n.value?.trim()));
    // Existing card/date/disease/address values can fail pattern or custom
    // validation too. Preserve only readiness, never the validation message.
    known.forEach(n => {
      if (n.value.trim() && (n.validity?.valid === false || n.getAttribute('data-grab-valid') === 'false')) snapshot.other_required.push(false);
    });
    const submitForm = document.querySelector(SUBMIT_SELECTOR)?.form;
    all('input,select,textarea').forEach(n => {
      if (!known.has(n) && !n.required && n.willValidate && !n.validity.valid && (!submitForm || n.form === submitForm)) snapshot.other_required.push(false);
    });
    all('[name="sch_data"]').forEach(n => {
      if (snapshot.schedule_ids.length === 1) {
        snapshot.dates.push(...scheduleRecordDates(n.value, snapshot.schedule_ids[0]));
      }
    });
    all('#jzdate').forEach(n => snapshot.dates.push(...Array.from(n.parentElement.textContent.matchAll(/(20\d{2})年(\d{2})月(\d{2})日/g), m => `${m[1]}-${m[2]}-${m[3]}`)));
    return snapshot;
  }

  function validFormDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return false;
    const parsed = new Date(value + 'T00:00:00Z');
    return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0,10) === value;
  }

  function decideBookingPreparation(snapshot, selection, values = {}) {
    const blockers = [], writes = [], sources = {};
    let memberId = selection.member_id || null, memberIndex = null, member = null;
    const members = snapshot.members;
    let matches = memberId ? members.filter(m => m.ids.includes(memberId)) : [];
    if (!memberId && selection.member_label) matches = members.filter(m => m.label === selection.member_label);
    if (!memberId && !selection.member_label) matches = members.length === 1 ? members : [];
    if (matches.length === 1) {
      member = matches[0]; memberId ||= member.ids[0]; memberIndex = member.index;
      if (member.ids.length !== 1 || !member.actionable || member.blocked) blockers.push('member.blocked');
    } else if (!matches.length && !members.length && memberId && JSON.stringify(snapshot.hidden_members) === JSON.stringify([memberId])) {
      member = null;
    } else if (!matches.length && !members.length && !memberId && snapshot.hidden_members.length === 1 && snapshot.hidden_members[0]) {
      memberId = snapshot.hidden_members[0];
    } else blockers.push(memberId ? 'member.mismatch' : 'member.ambiguous');
    if (snapshot.schedule_ids.length !== 1 || snapshot.schedule_ids[0] !== selection.schedule_id) blockers.push('schedule.mismatch');
    const timeValue = selection.appointment_value ?? null;
    const times = snapshot.times.filter(t => t.value === timeValue);
    if ((snapshot.times.length || timeValue) && (times.length !== 1 || !times[0].actionable)) blockers.push('time.mismatch');
    const dates = [...new Set([...snapshot.dates, selection.date].filter(Boolean))];
    if (dates.some(d => !validFormDate(d)) || dates.length > 1) blockers.push('date.conflict');
    Object.entries(snapshot.fields).forEach(([key, controls]) => {
      if (controls.length !== 1) { blockers.push(key + '.ambiguous'); return; }
      const f = controls[0];
      let existing = f.value, desired = values[key] || '', source = desired ? 'config' : null;
      if (key.startsWith('address.') && member) {
        const memberValue = member.address[key.split('.')[1]] || '';
        if (memberValue) {
          const options = f.options.filter(o => !o.disabled && (o.value === desired || o.label === desired));
          const desiredValue = options.length === 1 ? options[0].value : desired;
          if (desired && desiredValue !== memberValue) {
            if (existing !== desiredValue) blockers.push(key + '.conflict');
          } else { desired = memberValue; source = 'member'; }
        }
      }
      if (key === 'date') { desired = dates.length === 1 ? dates[0] : ''; source = desired ? 'schedule' : null; }
      if (key === 'accept') {
        if (!f.checked) blockers.push('accept.required');
        sources[key] = f.checked ? 'existing' : 'missing'; return;
      }
      if (f.kind === 'select') {
        if (existing === '0') existing = '';
        if (desired) {
          const options = f.options.filter(o => !o.disabled && !['','0'].includes(o.value) && (o.value === desired || o.label === desired));
          if (options.length !== 1) { blockers.push(key + '.option'); return; }
          desired = options[0].value;
        }
      }
      if (existing) {
        sources[key] = 'existing';
        if ((desired && desired !== existing) || (key === 'date' && !validFormDate(existing))) blockers.push(key + '.conflict');
      } else if (desired) {
        sources[key] = source;
        if (!f.actionable) blockers.push(key + '.disabled');
        else writes.push({field:key,value:desired,kind:f.kind});
      } else { sources[key] = 'missing'; blockers.push(key + '.required'); }
    });
    if (!snapshot.other_required.every(Boolean)) blockers.push('other.required');
    if (JSON.stringify(snapshot.submit) !== '[true]') blockers.push('submit.control');
    const unique = [...new Set(blockers)].sort();
    const hard = unique.some(b => !b.endsWith('.required') && !b.endsWith('.option'));
    return {state:unique.length ? 'AWAITING_MANUAL_CONFIRMATION' : 'PREPARED',blockers:unique, member_id:memberId, member_index:memberIndex, schedule_id:selection.schedule_id,appointment_value:timeValue,sources,writes:hard ? [] : writes,can_prepare:!hard};
  }

  function formSelection(formState, memberSelection) {
    return {member_id:memberSelection.memberId, schedule_id:formState.scheduleId, appointment_value:formState.appointmentValue ?? null, date:formState.expectedDate ?? null};
  }

  function formValues(addressConfig = {}, bookingConfig = {}) {
    return {card:bookingConfig.clinicCard, disease_input:bookingConfig.diseaseDescription, disease_content:bookingConfig.diseaseDescription,
      ...Object.fromEntries(['province','city','area','detail'].map(k => ['address.' + k,addressConfig[k]]))};
  }

  function bookingSettingsMatch(settings) {
    const inputs = value => [value.target, value.member, value.filters, value.address, value.booking];
    // Private in-memory comparison; settings from another tab can change while
    // this controller awaits DOM preparation, consent, settle or journal hashing.
    const current = readSettings();
    return !current.runtime.startBlocked && JSON.stringify(inputs(current)) === JSON.stringify(inputs(settings));
  }

  function selectionReady(snapshot, decision) {
    const checked = snapshot.members.filter(m => m.checked);
    const memberReady = (decision.member_index === null || (checked.length === 1 && checked[0].index === decision.member_index)) && snapshot.hidden_members.every(v => v === decision.member_id);
    return memberReady && (!decision.appointment_value || JSON.stringify(snapshot.times.filter(t => t.selected).map(t => t.value)) === JSON.stringify([decision.appointment_value]));
  }

  function applyBookingDecision(snapshot, decision, guard = () => true) {
    if (!canaryMayPrepare() || !decision.can_prepare) return;
    if (decision.member_index !== null) {
      const matches = Array.from(document.querySelectorAll('input[type="radio"]')).filter(n => n.value === decision.member_id);
      if (matches.length !== 1 || !formActionable(matches[0])) return;
      if (!matches[0].checked) { if (!guard()) throw new Error("cancelled"); matches[0].click(); }
    }
    if (decision.appointment_value) {
      const matches = Array.from(document.querySelectorAll('#delts li[val]')).filter(n => n.getAttribute('val') === decision.appointment_value);
      if (matches.length !== 1 || !formActionable(matches[0])) return;
      if (!timeSelected(matches[0])) { if (!guard()) throw new Error('cancelled'); matches[0].click(); }
    }
    for (const write of decision.writes) {
      const controls = Array.from(document.querySelectorAll(FORM_FIELDS[write.field]));
      if (controls.length !== 1) return;
      const n = controls[0];
      if (n.value.trim() && !(write.kind === 'select' && n.value === '0')) continue;
      if (n.matches(':disabled') || n.readOnly) return;
      if (!guard()) throw new Error("cancelled");
      n.value = write.value;
      n.dispatchEvent(new Event('input', {bubbles:true}));
      n.dispatchEvent(new Event('change', {bubbles:true}));
    }
  }

  function resolveMemberSelection(memberConfig) {
    const snapshot = readBookingSnapshot();
    const decision = decideBookingPreparation(snapshot, {member_id:memberConfig.memberId,member_label:memberConfig.memberLabel,schedule_id:snapshot.schedule_ids[0],appointment_value:snapshot.times[0]?.value});
    const blocker = decision.blockers.find(b => b.startsWith('member.'));
    if (blocker) return {ok:false, reason:'Member selection requires manual action.', blocker};
    return {ok:true,memberId:decision.member_id,radio:decision.member_index === null ? null : document.querySelectorAll('input[type="radio"]')[decision.member_index]};
  }

  function readBookingFormReadiness(formState, memberSelection, addressConfig, bookingConfig) {
    const snapshot = readBookingSnapshot();
    const decision = decideBookingPreparation(snapshot, formSelection(formState, memberSelection), formValues(addressConfig, bookingConfig));
    return {ok:!decision.blockers.length && !decision.writes.length && selectionReady(snapshot, decision),missing:decision.blockers,decision};
  }

  async function prepareBookingFormForSubmit(formState, memberSelection, addressConfig, bookingConfig = CONFIG_DEFAULTS.booking, options = {}) {
    const attempts = Math.min(3, Math.max(1, Number(options.attempts ?? bookingConfig.maxPreSubmitAttempts ?? 3)));
    const delayMs = Math.max(0, Number(options.delayMs ?? 250));
    let readiness;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const snapshot = readBookingSnapshot();
      const decision = decideBookingPreparation(snapshot, formSelection(formState, memberSelection), formValues(addressConfig, bookingConfig));
      applyBookingDecision(snapshot, decision, options.guard);
      readiness = readBookingFormReadiness(formState, memberSelection, addressConfig, bookingConfig);
      if (readiness.ok) return {ok:true, attempt, readiness};
      if (decision.blockers.some(b => /\.(conflict|ambiguous|mismatch|blocked)$/.test(b))) return {ok:false,attempt,readiness};
      if (attempt < attempts) await sleepMs(delayMs);
    }
    return {ok:false,attempt:attempts,readiness};
  }

  function resolveBookingSubmitSettleMs(settings, autoOpenedFromDoctor) {
    if (!autoOpenedFromDoctor) {
      return 0;
    }
    return pickDelayMs(
      settings?.pacing?.bookingSubmitSettleMs ??
        CONFIG_DEFAULTS.pacing.bookingSubmitSettleMs,
    );
  }

  async function waitForBookingSubmitSettle(settings, autoOpenedFromDoctor) {
    const delayMs = resolveBookingSubmitSettleMs(settings, autoOpenedFromDoctor);
    if (delayMs <= 0) {
      return { waited: false, delayMs: 0 };
    }
    setSummary("info", "Waiting for booking page initialization before submit.", {
      delayMs,
      source: "doctor-page-auto-open",
    });
    await sleepMs(delayMs);
    return { waited: true, delayMs };
  }

  function isVisible(element) {
    if (!element) {
      return false;
    }
    const style = globalThis.getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden";
  }

  function findSubmitControl() {
    const selector = SUBMIT_SELECTOR;
    const candidates = Array.from(document.querySelectorAll(selector));
    if (candidates.length !== 1 || !isVisible(candidates[0]) || candidates[0].disabled || typeof candidates[0].click !== "function" || (candidates[0].getClientRects && !formActionable(candidates[0]))) return { method: "not-found", target: null };
    return { method: "selector", target: selector, element: candidates[0] };
  }

  function triggerSubmitControl(control = findSubmitControl()) {
    if (canaryLatched() && !(canaryAlive() && activeCanary.approvedSubmission)) return { method: "not-found", target: null };
    if (control.method !== "selector") return { method: "not-found", target: null };
    return { method: control.method, target: control.target, activation: activateSubmitElement(control.element) };
  }

  function activateSubmitElement(element) {
    if (!element) {
      return { method: "none" };
    }
    element.scrollIntoView?.({ block: "center", inline: "center" });
    element.focus?.({ preventScroll: true });
    if (typeof element.click === "function") {
      element.click();
      return { method: "native-click" };
    }
    throw new Error("manual control required");
  }

  async function markSubmitInProgress(formState, memberSelection, _fillResult, _attemptCount, target = readState().lastTarget, guard = () => true) {
    const owner = browserLeader;
    if (!ownsBrowserLeader(owner)) throw new Error("cancelled");
    const record = await beginAttempt([target?.unitId, target?.depId, target?.doctorId, memberSelection.memberId, formState.scheduleId, formState.appointmentValue], () => ownsBrowserLeader(owner) && guard());
    activeControllerId = null;
    patchState((next) => ({ ...next, running: false, controllerId: null, pendingBooking: null, submittingBooking: record }));
    return record;
  }

  async function submitTransaction(...args) {
    if (submissionBlocked()) return "OUTCOME_UNKNOWN";
    return withBrowserLeader(() => submitTransactionOwned(...args), { reuse: true });
  }

  async function submitTransactionOwned(control, formState, memberSelection, target, authorized = false, evidenceAdapter = null, guard = () => true) {
    const owner = browserLeader;
    if (submissionBlocked()) return "OUTCOME_UNKNOWN";
    if (!canaryMaySubmit(target, formState, memberSelection) || !authorized || control.method !== "selector") return "AWAITING_MANUAL_CONFIRMATION";
    let record;
    try { record = await markSubmitInProgress(formState, memberSelection, null, 1, target, () => guard() && canaryMaySubmit(target, formState, memberSelection)); }
    catch (error) { return error.message === "cancelled" ? "AWAITING_MANUAL_CONFIRMATION" : "OUTCOME_UNKNOWN"; }
    let outcome = "OUTCOME_UNKNOWN";
    try {
      if (!ownsBrowserLeader(owner)) throw new Error("cancelled");
      triggerSubmitControl(control);
      // No live evidence/follow-up adapter is verified. Unknown controls, terms,
      // security checks and payment remain manual. Never repeat a click.
      if (evidenceAdapter) {
        const evidence = await evidenceAdapter();
        const expected = [target.unitId, target.depId, target.doctorId, memberSelection.memberId, formState.scheduleId, formState.appointmentValue];
        if (evidence && TERMINAL.has(evidence.state) && JSON.stringify(evidence.selection) === JSON.stringify(expected)) outcome = evidence.state;
      }
    } catch (_error) { outcome = "OUTCOME_UNKNOWN"; }
    try { await finishAttempt(record.attempt_id, outcome); }
    catch (_error) { outcome = "OUTCOME_UNKNOWN"; }
    return outcome;
  }

  function visibleMessagesSnapshot() {
    return Array.from(
      document.querySelectorAll(
        ".wrong,.warning,.import,.fine,.tips,.msg,.message,.error,.err,.layui-layer-content,.select-member-close,.select-vertifycode-close,.tip,.order-tit",
      ),
    )
      .map((element) => compactText(element.textContent))
      .filter(Boolean);
  }

  function inspectBookingPage(beforeUrl) {
    const currentUrl = location.href;
    const hasBookingForm = Boolean(document.querySelector("#suborder, form"));
    const hasSubmitButton = Boolean(
      document.querySelector(
        "#suborder #submitbtn, #suborder input[type='submit'], #suborder button[type='submit'], #submit_booking",
      ),
    );
    const visibleMessages = visibleMessagesSnapshot();
    return {
      success: false,
      state: "OUTCOME_UNKNOWN",
      currentUrl,
      hasBookingForm,
      hasSubmitButton,
      visibleMessages,
      rateLimitMessage: extractRateLimitMessage(visibleMessages),
    };
  }

  function isLoginExpiredPage() {
    const current = new URL(location.href);
    return ['www.91160.com','user.91160.com'].includes(current.hostname) && current.pathname === '/login.html';
  }

  function navigateToDoctorPage(target, owner) {
    if (!ownsBrowserLeader(owner)) return false;
    if (!isCompleteTarget(target)) {
      setSummary("error", "Cannot return to doctor page; target is incomplete.", target);
      patchState((state) => ({ ...state, running: false }));
      return;
    }
    location.replace(buildDoctorUrl(target));
    return true;
  }

  function startRun() {
    const controllerId = prepareManualControllerStart("doctor");
    if (!controllerId) {
      return;
    }
    setSummary("info", "Started.", "");
    bootstrapController(controllerId);
  }

  function stopRun(reason = "Stopped.") {
    releaseBrowserLeader();
    activeControllerId = null;
    patchState((state) => ({
      ...state,
      running: false,
      controllerId: null,
      pendingBooking: null,
      submittingBooking: submissionBlocked() ? { state: "OUTCOME_UNKNOWN" } : null,
      outcome: submissionBlocked() ? "OUTCOME_UNKNOWN" : reason === "Stopped." ? state.outcome : "AWAITING_MANUAL_CONFIRMATION",
    }));
    setSummary("info", reason, "");
  }

  async function waitUntilStartAt(settings, controllerId) {
    const guard = () => isControllerActive(controllerId);
    if (settings.runtime.startBlocked) {
      stopRun("Saved settings require manual correction.");
      return false;
    }
    if (!settings.runtime.startAt) return guard();
    const target = Date.parse(settings.runtime.startAt);
    while (guard() && Date.now() < target) {
      const remaining = target - Date.now();
      setSummary("info", "Waiting for configured start time.", "");
      if (!await waitReadDelay(Math.min(5000, remaining), guard)) return false;
    }
    if (!guard()) return false;
    if (Date.now() - target <= settings.schedule.lateStartGraceSeconds * 1000) return true;
    // Auto start/reload has no interactive authorization. Only a fresh Start
    // in this document can open the late-start confirmation dialog.
    const accepted = manualStartControllerId === controllerId && typeof globalThis.confirm === 'function'
      && globalThis.confirm("已超过定时启动宽限期，是否现在开始轮询？");
    if (!accepted || !guard()) {
      stopRun("Scheduled start missed; manual confirmation required.");
      return false;
    }
    return true;
  }

  async function recoverSession(target, reason, settings) {
    lastResolvedUserKey = null;
    lastResolvedUserKeySource = null;
    consentRunNonce = null;
    activeConsentBinding = null;
    if (submissionBlocked()) { stopRun(); return false; }
    const state = readState();
    if (!settings.session.recoveryEnabled || state.sessionRecoveryAttempts >= settings.session.recoveryMaxAttempts) {
      stopRun('Session recovery disabled; manual login required.');
      return false;
    }
    patchState(next => ({...next, sessionRecoveryAttempts: next.sessionRecoveryAttempts + 1, sessionState: 'EXPIRED'}));
    // The operator logs in, returns to the target, and explicitly presses Start.
    // Start re-resolves target; booking rechecks member, consent and pending.
    stopRun('Login expired; manual login required.');
    return false;
  }

  function deferRead(delayMs) {
    readMonotonicDeadline = Math.max(readMonotonicDeadline ?? 0, leaderNow() + delayMs);
    patchState(next => ({...next, readNotBeforeAt: Math.max(Number(next.readNotBeforeAt) || 0, Date.now() + delayMs)}));
  }

  function remainingReadDelay() {
    // Import a cross-document epoch hint once, then use only the monotonic
    // deadline. Wall-clock corrections must not stretch or shorten intervals.
    if (readMonotonicDeadline === null) {
      readMonotonicDeadline = leaderNow() + Math.max(0, Number(readState().readNotBeforeAt || 0) - Date.now());
    }
    return Math.max(0, readMonotonicDeadline - leaderNow());
  }

  async function waitReadDelay(delayMs, guard) {
    const deadline = leaderNow() + delayMs;
    while (guard()) {
      const remaining = deadline - leaderNow();
      if (remaining <= 0) return true;
      let timer, cancel;
      try {
        const ready = await new Promise(resolve => {
          cancel = () => resolve(false);
          readCancellations.add(cancel);
          // Chunk long server hints to avoid JS setTimeout overflow and keep
          // cancellation responsive. No new read occurs between chunks.
          timer = setTimeout(() => resolve(guard()), Math.min(30000, remaining));
        });
        if (!ready) return false;
      } finally { clearTimeout(timer); readCancellations.delete(cancel); }
    }
    return false;
  }

  async function handleReadFailure(error, target, settings, controllerId) {
    if (!isControllerActive(controllerId) || error.sessionState === 'CANCELLED') return false;
    const state = error.sessionState || 'UNKNOWN';
    patchState(next => ({...next, sessionState: state}));
    if (state === 'EXPIRED') return recoverSession(target, '', settings);
    if (!['TRANSIENT_FAILURE', 'RATE_LIMITED'].includes(state)) {
      stopRun('Session requires manual inspection.');
      setSummary('error', 'Session requires manual inspection.', '');
      return false;
    }
    const limited = state === 'RATE_LIMITED';
    const next = patchState(value => ({...value, readFailures: Number(value.readFailures || 0) + 1, readRateLimits: Number(value.readRateLimits || 0) + (limited ? 1 : 0)}));
    if (next.readFailures >= 5 || next.readRateLimits >= 5) {
      stopRun('Read-only retry budget exhausted; continue manually.');
      setSummary('error', 'Read-only retry budget exhausted; continue manually.', '');
      return false;
    }
    const jitter = Math.random() * Math.min(30000, 1000 * 2 ** (next.readFailures - 1));
    const delay = Math.max(3000, pickDelayMs(settings.pacing.pollMs), jitter, error.retryAfterMs || 0, limited ? pickDelayMs(settings.pacing.rateLimitCooldownMs) : 0);
    deferRead(delay);
    setSummary('warn', limited ? 'Schedule polling hit rate limiting.' : 'Schedule polling request failed.', {attempt: next.readFailures, delayMs: delay});
    return waitReadDelay(delay, () => isControllerActive(controllerId));
  }

  async function runDoctorPageController(controllerId) {
    if (canaryLatched()) return;
    return withBrowserLeader(() => runDoctorPageControllerOwned(controllerId));
  }

  async function runDoctorPageControllerOwned(controllerId) {
    const settings = readSettings();
    const state = readState();
    if (!isControllerActive(controllerId)) {
      if (!state.running) {
        setSummary("info", "Ready. Press Start to poll this doctor page.", "");
      }
      return;
    }
    if (!state.running) {
      setSummary("info", "Ready. Press Start to poll this doctor page.", "");
      return;
    }

    if (settings.runtime.startBlocked) {
      stopRun("Saved settings require manual correction.");
      return;
    }
    const resolved = resolveTargetFromSnapshot(
      snapshotCurrentDoctorPage(),
      settings.target,
    );
    if (!resolved.ok) {
      stopRun("Doctor target resolution failed.");
      return;
    }
    const target = resolved.target;
    patchState((next) => ({ ...next, lastTarget: target }));

    const canonicalUrl = buildDoctorUrl(target);
    if (canonicalUrl !== `${location.origin}${location.pathname}`) {
      setSummary("info", "Redirecting to canonical doctor page.", canonicalUrl);
      location.replace(canonicalUrl);
      return;
    }

    if (!await waitUntilStartAt(settings, controllerId)) return;

    while (isControllerActive(controllerId)) {
      const activeSettings = readSettings();
      const budget = readState();
      if (budget.readFailures >= 5 || budget.readRateLimits >= 5) {
        stopRun('Read-only retry budget exhausted; continue manually.');
        setSummary('error', 'Read-only retry budget exhausted; continue manually.', '');
        return;
      }
      if (!await waitReadDelay(remainingReadDelay(), () => isControllerActive(controllerId))) return;
      let payload;
      try {
        payload = await fetchDoctorSchedule(target, activeSettings);
        if (!isControllerActive(controllerId)) return;
        const assessment = classifySchedule(payload);
        if (assessment.state !== 'VALID') throw readError(assessment.state, assessment.failureClass);
      } catch (error) {
        if (await handleReadFailure(error, target, activeSettings, controllerId)) continue;
        return;
      }
      patchState(next => ({...next, pollAttempt: next.pollAttempt + 1, readFailures: 0, readRateLimits: 0, sessionRecoveryAttempts: 0, sessionState: 'VALID', lastKeepAliveAt: Date.now()}));
      deferRead(Math.max(3000, pickDelayMs(activeSettings.pacing.pollMs)));

      const slots = filterSlots(
        parseDoctorSchedulePayload(payload, target),
        target,
        activeSettings.filters,
      );
      const nextSlot = pickNextSlot(slots);
      if (nextSlot) {
        patchState((next) => ({
          ...next,
          submittingBooking: null,
          pendingBooking: {
            unitId: target.unitId,
            depId: target.depId,
            doctorId: target.doctorId,
            scheduleId: nextSlot.scheduleId,
            date: nextSlot.date,
          },
        }));
        setSummary(
          "info",
          "Matched slot; opening booking page.",
          compactText(`${nextSlot.date} ${nextSlot.dayPeriod} ${nextSlot.timeRange}`),
        );
        await sleepMs(pickDelayMs(activeSettings.pacing.pageActionMs));
        if (!isControllerActive(controllerId)) return;
        location.replace(buildBookingUrl(target, nextSlot.scheduleId));
        return;
      }

      setSummary("debug", "No bookable matching slot yet.", {
        target,
        filters: activeSettings.filters,
      });
      refreshPanel();
      if (!await waitReadDelay(remainingReadDelay(), () => isControllerActive(controllerId))) return;
    }
  }

  async function returnToDoctorAfterCurrentAttempt(target, message, delayConfig) {
    const owner = browserLeader;
    const delayMs = pickDelayMs(delayConfig);
    setSummary("warn", message, `Returning to doctor page in ${delayMs} ms.`);
    await sleepMs(delayMs);
    navigateToDoctorPage(target, owner);
  }

  async function runBookingPageController(controllerId) {
    if (canaryLatched()) return;
    return withBrowserLeader(() => runBookingPageControllerOwned(controllerId));
  }

  async function runBookingPageControllerOwned(controllerId) {
    const settings = readSettings();
    const guard = () => {
      if (!isControllerActive(controllerId)) return false;
      if (!bookingSettingsMatch(settings)) {
        stopRun("Booking settings changed; press Start to review the updated scenario.");
        return false;
      }
      return true;
    };
    const bookingTarget = parseBookingUrl(location.href);
    const state = readState();
    const autoOpenedFromDoctor = Boolean(state.pendingBooking?.scheduleId);
    if (!bookingTarget) {
      stopRun("Unsupported booking page URL.");
      return;
    }
    const target = {
      unitId: bookingTarget.unitId,
      depId: bookingTarget.depId,
      doctorId:
        normalizeOptionalValue(state.pendingBooking?.doctorId) ??
        normalizeOptionalValue(settings.target.doctorId),
    };
    if (!isControllerActive(controllerId)) {
      if (!state.running) {
        setSummary("info", "Booking page loaded while runner is stopped.", "");
      }
      return;
    }
    if (!state.running) {
      setSummary("info", "Booking page loaded while runner is stopped.", "");
      return;
    }
    if (settings.runtime.startBlocked) {
      stopRun("Saved settings require manual correction.");
      return;
    }
    // The handoff is the proof connecting this schedule to the polled doctor.
    // A redirect or manual navigation to another booking must not reuse it.
    if (!isResolvedTarget(target) || (autoOpenedFromDoctor && (
      state.pendingBooking.unitId !== bookingTarget.unitId ||
      state.pendingBooking.depId !== bookingTarget.depId ||
      state.pendingBooking.scheduleId !== bookingTarget.scheduleId
    )) || !areTargetsCompatible(settings.target, target)) {
      stopRun("Booking form invalid.");
      return;
    }
    if (isLoginExpiredPage()) {
      await recoverSession(target, "booking page requires login", settings);
      return;
    }

    const rateLimitOnLoad = extractRateLimitMessage([
      document.body?.innerText ?? "",
      document.documentElement?.outerHTML ?? "",
    ]);
    if (rateLimitOnLoad) {
      const failures = Number(state.preSubmitFailures ?? 0) + 1;
      patchState((next) => ({ ...next, preSubmitFailures: failures }));
      if (failures >= settings.booking.maxPreSubmitAttempts) {
        stopRun("Booking form preparation failed; manual action required.");
        return;
      }
      await returnToDoctorAfterCurrentAttempt(
        target,
        "Booking page hit rate limiting.",
        settings.pacing.rateLimitCooldownMs,
      );
      return;
    }

    const memberSelection = resolveMemberSelection(settings.member);
    if (!memberSelection.ok) {
      stopRun("Member selection failed.");
      return;
    }

    const formState = parseBookingFormState(settings.filters, bookingTarget.scheduleId);
    if (!formState.isValid) {
      stopRun("Booking form invalid.");
      return;
    }

    formState.expectedDate = state.pendingBooking?.date ?? null;
    if (formState.scheduleId !== bookingTarget.scheduleId) { stopRun("Booking form invalid."); return; }
    const preparation = await prepareBookingFormForSubmit(
      formState,
      memberSelection,
      settings.address,
      settings.booking,
      { guard },
    );
    if (!guard()) return;
    if (!preparation.ok) {
      stopRun("Booking form preparation failed; manual action required.");
      return;
    }
    let authorized = false;
    try {
      authorized = settings.booking.submitMode === "auto" && await ensureSubmissionConsent(target, memberSelection, { interactive: readState().interactiveConsent === true });
    } catch (_error) {
      stopRun("Submission outcome unknown; verify original site records.");
      return;
    }
    if (!authorized) {
      patchState((next) => ({
        ...next,
        running: false,
        pendingBooking: null,
        submittingBooking: null,
        outcome: "AWAITING_MANUAL_CONFIRMATION",
      }));
      setSummary(
        "info",
        "Booking form prepared; waiting for manual submit.",
        {
          scheduleId: formState.scheduleId,
          appointmentValue: formState.appointmentValue,
          appointmentLabel: formState.appointmentLabel,
          memberId: memberSelection.memberId,
          ready: true,
        },
      );
      renderPanel();
      return;
    }

    const settle = await waitForBookingSubmitSettle(settings, autoOpenedFromDoctor);
    if (settle.waited) {
      appendLog("debug", "Waited for booking page initialization before submit.", settle);
    }
    await sleepMs(pickDelayMs(settings.pacing.pageActionMs));
    // Stop/restart during an awaited prepare/settle revokes this controller.
    if (!guard()) return;
    const submitControl = findSubmitControl();
    if (submitControl.method === "not-found") {
      stopRun("Could not find a submit control on the booking page.");
      return;
    }
    const outcome = await submitTransaction(submitControl, formState, memberSelection, target, authorized, null, () => guard() && consentStillValid() && readSettings().booking.submitMode === "auto" && readBookingFormReadiness(formState, memberSelection, settings.address, settings.booking).ok && findSubmitControl().element === submitControl.element);
    patchState((next) => ({ ...next, running: false, outcome }));
    setSummary("warn", outcome === "OUTCOME_UNKNOWN" ? "Submission outcome unknown; verify original site records." : "Booking form prepared; waiting for manual submit.");
    renderPanel();
  }

  const DIAGNOSTIC_MESSAGES = {
    extension_storage_required: '请使用 Tampermonkey 打开脚本。当前仅可查看面板和自检。',
    web_locks_available: '浏览器互斥能力可用', web_locks_missing: '缺少 Web Locks，自动运行不可用',
    settings_valid: '设置格式有效', settings_unavailable: '设置无效，请在「设置」中修正',
    journal_valid: '本地提交记录有效，无待核对项', journal_not_initialized: '尚未初始化提交记录',
    pending_verification: '存在未核对的提交，请先检查原站预约记录', journal_unavailable: '提交记录不可用，请人工核对',
    target_resolved: '当前医生目标可解析', target_unresolved: '无法核实当前医生目标，请返回医生页或明确配置目标',
    page_visible: '当前页面可见', page_hidden: '页面隐藏时自动操作会暂停',
    readonly_canary_required: '服务端登录态尚未验证；请运行只读 canary', login_required: '当前停留登录页，请先人工登录',
  };

  function diagnosticSnapshot() {
    const checks = [];
    const add = (id, status, code, extra = {}) => checks.push({id,status,code,...extra});
    add('coordination', navigator.locks?.request ? 'ok' : 'blocked', navigator.locks?.request ? 'web_locks_available' : 'web_locks_missing');
    let settings;
    try {
      // Diagnostics validate the active store without writing a migration.
      settings = normalizeSettings(readStoredSettings());
      if (settings.runtime.startBlocked) throw new Error('settings');
      add('settings','ok','settings_valid');
    } catch (_) { add('settings','blocked',hasExtensionStorage() ? 'settings_unavailable' : 'extension_storage_required'); }
    try {
      const raw = localStorage.getItem(JOURNAL_KEY);
      if (raw === null) add('journal','warning','journal_not_initialized');
      else {
        const journal = JSON.parse(raw); validateJournal(journal);
        const count = journal.attempts.filter(r => UNRESOLVED.has(r.state)).length;
        add('journal',count ? 'blocked' : 'ok',count ? 'pending_verification' : 'journal_valid',{pending_count:count});
      }
    } catch (_) { add('journal','blocked','journal_unavailable'); }
    let resolved = false;
    try {
      if (parseDoctorPageUrl(location.href)) resolved = resolveTargetFromSnapshot(snapshotCurrentDoctorPage(), settings?.target || {}).ok;
      else {
        const current = parseBookingUrl(location.href);
        const state = JSON.parse(sessionStorage.getItem(STATE_KEY) || '{}');
        const pending = state.pendingBooking;
        const target = pending || (current && settings ? canaryBookingTarget(current, settings) : null);
        resolved = Boolean(current && isResolvedTarget(target) && areTargetsCompatible(settings?.target,target) &&
          target.unitId === current.unitId && target.depId === current.depId && (!pending || pending.scheduleId === current.scheduleId));
      }
    } catch (_) { /* Keep diagnostic output closed and free of page values. */ }
    add('target',resolved ? 'ok' : 'blocked',resolved ? 'target_resolved' : 'target_unresolved');
    add('visibility',document.visibilityState === 'hidden' ? 'warning' : 'ok',document.visibilityState === 'hidden' ? 'page_hidden' : 'page_visible');
    add('site_session',isLoginExpiredPage() ? 'blocked' : 'warning',isLoginExpiredPage() ? 'login_required' : 'readonly_canary_required');
    const status = checks.some(c => c.status === 'blocked') ? 'blocked' : checks.some(c => c.status === 'warning') ? 'warning' : 'ok';
    return {version:1,status,live_checked:false,checks};
  }

  // A canary latch survives navigation/reload, but approvals are memory-only.
  // Start/reset/valid product consent cannot turn a low-level canary into auto.
  const CANARY_KEY = 'grab160.canary.v1';
  const CANARY_TARGET_KEY = 'grab160.canaryTarget.v1';
  let activeCanary = null;
  function canaryLatched() {
    try { return globalThis.sessionStorage?.getItem(CANARY_KEY) !== null && globalThis.sessionStorage?.getItem(CANARY_KEY) !== undefined; }
    catch (_error) { return true; }
  }
  function canaryAlive(policy = activeCanary) {
    return Boolean(policy && policy === activeCanary && policy.valid && leaderNow() < policy.deadline);
  }
  function canaryMayPrepare() {
    return !canaryLatched() || (canaryAlive() && activeCanary.level !== 'readonly' && activeCanary.prepareApproved);
  }
  function canaryScenario(target, form, member) {
    return JSON.stringify([target.unitId, target.depId, target.doctorId, member.memberId, form.scheduleId, form.expectedDate, form.appointmentValue ?? null]);
  }
  function canaryMaySubmit(target, form, member) {
    return !canaryLatched() || (canaryAlive() && activeCanary.level === 'submit' && activeCanary.liveE2e && activeCanary.liveBooking && activeCanary.approvedSubmission === canaryScenario(target, form, member));
  }

  function armCanary() {
    globalThis.sessionStorage.setItem(CANARY_KEY, 'locked');
    stopRun();
  }

  function canaryBookingTarget(booking, settings) {
    const raw = globalThis.sessionStorage.getItem(CANARY_TARGET_KEY);
    if (raw === null) return settings.target; // Existing explicitly configured target.
    try {
      const saved = JSON.parse(raw);
      return isResolvedTarget(saved.target) && areTargetsCompatible(settings.target, saved.target) &&
        saved.date === settings.filters.startDate && saved.target.unitId === booking.unitId &&
        saved.target.depId === booking.depId && Array.isArray(saved.scheduleIds) &&
        saved.scheduleIds.includes(booking.scheduleId) ? saved.target : null;
    } catch (_error) { return null; }
  }

  function canaryBlockers(preparation) {
    const allowed = new Set(['member.blocked', 'member.mismatch', 'member.ambiguous',
      'schedule.mismatch', 'time.mismatch', 'date.conflict', 'other.required', 'submit.control']);
    for (const field of Object.keys(FORM_FIELDS)) {
      for (const suffix of ['ambiguous', 'conflict', 'option', 'disabled', 'required']) allowed.add(`${field}.${suffix}`);
    }
    const blockers = preparation?.readiness?.missing;
    if (!Array.isArray(blockers) || !blockers.length) return ['unclassified'];
    const safe = blockers.filter(code => allowed.has(code));
    if (safe.length !== blockers.length) safe.push('unclassified');
    return [...new Set(safe)].sort();
  }

  async function runCanaryFromPanel(body) {
    const settings = readSettings();
    const level = body.querySelector('[data-canary-level]').value;
    const booking = parseBookingUrl(location.href);
    const resolved = booking ? {target:canaryBookingTarget(booking, settings)} : resolveTargetFromSnapshot(snapshotCurrentDoctorPage(), settings.target);
    const options = {target:resolved.target, date:settings.filters.startDate, memberId:settings.member.memberId,
      scheduleId:booking?.scheduleId, LIVE_E2E:body.querySelector('[data-canary-e2e]').checked ? 1 : 0,
      LIVE_BOOKING:body.querySelector('[data-canary-booking]').checked ? 1 : 0};
    armCanary();
    const result = await runCanary(level, options);
    globalThis.alert(JSON.stringify(result)); // Safe status/counts only, local UI.
  }

  async function runCanary(level, options = {}) {
    if (!['readonly', 'prepare', 'submit'].includes(level)) throw new Error('Explicit canary level required');
    const emptyResult = (status) => ({status, level, polls:0, submitCalls:0, state:null});
    if (!hasExtensionStorage()) return emptyResult('extension_storage_required');
    if (level === 'readonly') globalThis.sessionStorage.removeItem(CANARY_TARGET_KEY);
    if (activeCanary || browserLeader) return emptyResult('leader_blocked');
    globalThis.sessionStorage.setItem(CANARY_KEY, 'locked');
    stopRun();
    const maxPolls = options.maxPolls ?? 3;
    const timeoutMs = options.timeoutMs ?? 120000;
    if (!Number.isInteger(maxPolls) || maxPolls < 1 || maxPolls > 10 || !Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600000) throw new Error('Invalid canary budget');
    if (level === 'submit' && !(options.LIVE_E2E === 1 && options.LIVE_BOOKING === 1)) return emptyResult('submit_gate_blocked');
    const settings = readSettings();
    if (settings.runtime.startBlocked) return emptyResult('settings_unavailable');
    if (!validFormDate(options.date) || (!isResolvedTarget(options.target) || options.target.unitId === '0')) return emptyResult('missing_target');
    if (level !== 'readonly' && (!options.memberId || !settings.filters.hours.length)) return emptyResult('missing_scenario');
    const policy = {level, valid:true, deadline:leaderNow()+timeoutMs, prepareApproved:false, approvedSubmission:null, liveE2e:options.LIVE_E2E === 1, liveBooking:options.LIVE_BOOKING === 1, polls:0, submitCalls:0};
    activeCanary = policy;
    const approve = options.ready ?? (async (phase, message) => globalThis.confirm(`${phase}: ${message}\nConfirm this specific local canary. No mixed runners. Unknown outcome requires original-site verification.`));
    let timer;
    const result = (status, state = null, reason = null, blockers = null) => ({status, level, polls:policy.polls, submitCalls:policy.submitCalls, state, ...(reason ? {reason} : {}), ...(blockers ? {blockers} : {})});
    try {
      const outcome = await withBrowserLeader(async (owner) => {
        const guard = () => canaryAlive(policy) && ownsBrowserLeader(owner) && bookingSettingsMatch(settings);
        const work = async () => {
          if (!await approve('ready', 'Log in manually and verify the current target page.') || !guard()) return result('not_ready');
          if (submissionBlocked()) return result('pending_blocked', 'OUTCOME_UNKNOWN');
          if (level === 'readonly') {
            const pageTarget = parseDoctorPageUrl(location.href);
            const resolved = resolveTargetFromSnapshot(snapshotCurrentDoctorPage(), {});
            if (!pageTarget || pageTarget.doctorId !== options.target.doctorId || !resolved.ok || JSON.stringify([resolved.target.unitId,resolved.target.depId,resolved.target.doctorId]) !== JSON.stringify([options.target.unitId,options.target.depId,options.target.doctorId])) return result('target_unresolved');
            for (let i = 0; i < maxPolls && guard(); i++) {
              policy.polls++;
              let payload;
              try { payload = await fetchDoctorSchedule(resolved.target, {...settings, filters:{...settings.filters,startDate:options.date}}); }
              catch (error) {
                const status = error.sessionState === 'EXPIRED' ? 'login_required' : error.sessionState === 'RATE_LIMITED' ? 'rate_limited' : error.sessionState === 'TRANSIENT_FAILURE' ? 'network_blocked' : error.sessionState === 'UNKNOWN' ? (error.failureClass === 'schema_drift' ? 'schema_blocked' : 'session_blocked') : null;
                if (status) return result(status);
                throw error;
              }
              if (!guard()) return result('inconclusive_timeout');
              const assessment = classifySchedule(payload);
              if (assessment.state === 'RATE_LIMITED') return result('rate_limited');
              if (assessment.state !== 'VALID') return result(assessment.state === 'EXPIRED' ? 'login_required' : assessment.failureClass === 'schema_drift' ? 'schema_blocked' : 'session_blocked');
              const slots = filterSlots(parseDoctorSchedulePayload(payload, resolved.target), resolved.target, settings.filters).filter(s => s.date === options.date && s.unitId === resolved.target.unitId && s.depId === resolved.target.depId);
              const available = slots.filter(s => s.status === 'available' && s.scheduleId);
              if (available.length) {
                globalThis.sessionStorage.setItem(CANARY_TARGET_KEY, JSON.stringify({
                  target:resolved.target, date:options.date, scheduleIds:available.map(s => s.scheduleId),
                }));
                return result('observed');
              }
              if (i + 1 < maxPolls) await sleepMs(Math.max(3000, pickDelayMs(settings.pacing.pollMs)));
            }
            return result('inconclusive_no_slots');
          }
          // Operator opens the exact booking link manually; canary never navigates
          // to another slot, retries a submission, or follows an unknown control.
          const pageTarget = parseBookingUrl(location.href);
          if (!pageTarget || pageTarget.unitId !== options.target.unitId || pageTarget.depId !== options.target.depId || pageTarget.scheduleId !== options.scheduleId) return result('target_unresolved');
          const member = resolveMemberSelection({memberId:options.memberId});
          const form = parseBookingFormState(settings.filters, options.scheduleId);
          form.expectedDate = options.date;
          if (!member.ok) return result('readiness_blocked', null, member.blocker);
          if (!form.isValid || form.scheduleId !== options.scheduleId) return result('readiness_blocked', null, 'booking_form');
          const description = `${options.target.unitId}/${options.target.depId}/${options.target.doctorId}; member ${member.memberId}; ${options.date}; schedule ${form.scheduleId}; time ${form.appointmentValue ?? ''}; fields from existing page/explicit settings`;
          if (!await approve('prepare', description) || !guard()) return result('prepare_not_approved');
          policy.prepareApproved = true;
          const preparation = await prepareBookingFormForSubmit(form, member, settings.address, settings.booking, {guard});
          if (!preparation.ok || !guard()) return result('readiness_blocked', null, 'preparation', canaryBlockers(preparation));
          if (level === 'prepare') return result('prepared', 'PREPARED');
          if (!await approve('submit', description + '; ONE FINAL CLICK') || !guard()) return result('submit_not_approved');
          policy.approvedSubmission = canaryScenario(options.target, form, member);
          const authorized = settings.booking.submitMode === 'auto' && await ensureSubmissionConsent(options.target, member, {interactive:true});
          if (!guard()) return result('inconclusive_timeout');
          const control = findSubmitControl();
          policy.submitCalls = 1;
          const state = await submitTransaction(control, form, member, options.target, authorized, null, () => guard() && consentStillValid() && readSettings().booking.submitMode === 'auto' && readBookingFormReadiness(form, member, settings.address, settings.booking).ok && findSubmitControl().element === control.element);
          return result('submit_observed', state);
        };
        return await Promise.race([work(), new Promise(resolve => { timer = setTimeout(() => { policy.valid = false; resolve(result('inconclusive_timeout', policy.submitCalls ? 'OUTCOME_UNKNOWN' : null)); }, Math.max(0, policy.deadline-leaderNow())); })]);
      });
      // The shared leader helper returns controller states when it blocks or fences work.
      if (outcome === 'AWAITING_MANUAL_CONFIRMATION') return result('leader_blocked', outcome);
      if (outcome === 'OUTCOME_UNKNOWN') return result('stopped', outcome);
      return outcome;
    } catch (_error) { return result('stopped', policy.submitCalls ? 'OUTCOME_UNKNOWN' : null); }
    finally { policy.valid = false; clearTimeout(timer); activeCanary = null; }
  }

  function normalizePanelPosition(position) {
    const left = Number(position?.left);
    const top = Number(position?.top);
    return Number.isFinite(left) && Number.isFinite(top)
      ? { left: Math.round(left), top: Math.round(top) }
      : null;
  }

  function readPanelPosition() {
    try {
      return normalizePanelPosition(
        JSON.parse(globalThis.localStorage?.getItem(PANEL_POSITION_KEY) ?? "null"),
      );
    } catch (_error) {
      return null;
    }
  }

  function writePanelPosition(position) {
    const normalized = normalizePanelPosition(position);
    if (normalized) {
      globalThis.localStorage?.setItem(PANEL_POSITION_KEY, JSON.stringify(normalized));
    }
  }

  function applyPanelPosition(panel, position) {
    const normalized = normalizePanelPosition(position);
    if (!normalized) {
      panel.style.top = "16px";
      panel.style.right = "16px";
      panel.style.left = "auto";
      return;
    }
    const rect = panel.getBoundingClientRect();
    panel.style.left = `${Math.max(8, Math.min(normalized.left, innerWidth - rect.width - 8))}px`;
    panel.style.top = `${Math.max(8, Math.min(normalized.top, innerHeight - rect.height - 8))}px`;
    panel.style.right = "auto";
  }

  function fitPanelToViewport(panel) {
    // Keep the current drag position, rather than restoring stale saved coordinates.
    applyPanelPosition(panel, panel.style.left === 'auto' ? null : panel.getBoundingClientRect());
  }

  function installPanelDragging(panel, title) {
    if (!panel || !title || title.dataset.dragInstalled === "1") {
      return;
    }
    title.dataset.dragInstalled = "1";
    title.style.cursor = "move";
    let drag = null;
    title.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      const rect = panel.getBoundingClientRect();
      drag = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        left: rect.left,
        top: rect.top,
      };
      title.setPointerCapture?.(event.pointerId);
      event.preventDefault();
    });
    title.addEventListener("pointermove", (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      applyPanelPosition(panel, {
        left: drag.left + event.clientX - drag.startX,
        top: drag.top + event.clientY - drag.startY,
      });
      event.preventDefault();
    });
    const finish = () => {
      if (!drag) return;
      const rect = panel.getBoundingClientRect();
      writePanelPosition({ left: rect.left, top: rect.top });
      drag = null;
    };
    title.addEventListener("pointerup", finish);
    title.addEventListener("pointercancel", finish);
    title.addEventListener("lostpointercapture", finish);
  }

  function createPanel() {
    let panel = document.getElementById(PANEL_ID);
    if (panel) {
      return panel;
    }
    panel = document.createElement("div");
    panel.id = PANEL_ID;
    panel.innerHTML = `
      <div class="grab160-title" title="拖动标题可移动面板">
        <div>
          <div class="grab160-title-main">挂号值守</div>
          <div class="grab160-title-sub">160Grab v${SCRIPT_VERSION}</div>
        </div>
        <span class="grab160-grip" aria-hidden="true"></span>
      </div>
      <div class="grab160-body"></div>
    `;
    Object.assign(panel.style, {
      position: "fixed",
      zIndex: "999999",
      width: "420px",
      maxWidth: "calc(100vw - 24px)",
      maxHeight: "86vh",
      overflow: "auto",
      padding: "14px",
      borderRadius: "10px",
      boxShadow:
        "0 0 0 1px rgba(188, 224, 217, 0.12), 0 18px 42px rgba(2, 12, 18, 0.36)",
      background: "#101d23",
      color: "#eef7f5",
      fontSize: "13px",
      lineHeight: "1.5",
      fontFamily:
        "ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, \"Segoe UI\", sans-serif",
    });
    const style = document.createElement("style");
    style.textContent = `
      #${PANEL_ID}, #${PANEL_ID} * {
        box-sizing: border-box;
        -webkit-font-smoothing: antialiased;
      }
      #${PANEL_ID} {
        scrollbar-color: rgba(116, 211, 197, 0.36) transparent;
      }
      #${PANEL_ID} button,
      #${PANEL_ID} input,
      #${PANEL_ID} select {
        font: inherit;
      }
      #${PANEL_ID} .grab160-title {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 2px 2px 12px;
        user-select: none;
        touch-action: none;
      }
      #${PANEL_ID} .grab160-title-main {
        color: #f5fffc;
        font-size: 17px;
        font-weight: 750;
        line-height: 1.15;
        letter-spacing: 0;
      }
      #${PANEL_ID} .grab160-title-sub {
        margin-top: 2px;
        color: #8ea7a5;
        font-size: 11px;
        font-weight: 600;
      }
      #${PANEL_ID} .grab160-grip {
        width: 18px;
        height: 12px;
        background: radial-gradient(circle, #8ea7a5 1.3px, transparent 1.6px) 0 0 / 6px 6px;
      }
      #${PANEL_ID} .grab160-body {
        display: flex;
        flex-direction: column;
        gap: 12px;
      }
      #${PANEL_ID} button {
        appearance: none;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        min-height: 40px;
        border: 1px solid rgba(188, 224, 217, 0.16);
        background: rgba(188, 224, 217, 0.07);
        color: #eef7f5;
        border-radius: 7px;
        padding: 7px 10px;
        cursor: pointer;
        font-weight: 650;
        transition:
          background-color 140ms cubic-bezier(0.23, 1, 0.32, 1),
          border-color 140ms cubic-bezier(0.23, 1, 0.32, 1),
          color 140ms cubic-bezier(0.23, 1, 0.32, 1),
          transform 120ms cubic-bezier(0.23, 1, 0.32, 1);
      }
      #${PANEL_ID} button:hover {
        border-color: rgba(116, 211, 197, 0.38);
        background: rgba(116, 211, 197, 0.14);
      }
      #${PANEL_ID} button:active {
        transform: scale(0.98);
      }
      #${PANEL_ID} button:focus-visible,
      #${PANEL_ID} input:focus-visible,
      #${PANEL_ID} select:focus-visible,
      #${PANEL_ID} summary:focus-visible,
      #${PANEL_ID} .grab160-help:focus-visible {
        outline: 2px solid rgba(116, 211, 197, 0.72);
        outline-offset: 2px;
      }
      #${PANEL_ID} .grab160-primary-button {
        background: #4fd1bd;
        border-color: #80e4d4;
        color: #062521;
        box-shadow: 0 1px 0 rgba(255, 255, 255, 0.18) inset;
      }
      #${PANEL_ID} .grab160-primary-button:hover {
        background: #6de0ce;
        border-color: #9af2de;
      }
      #${PANEL_ID} .grab160-danger-button {
        border-color: rgba(255, 138, 138, 0.32);
        color: #ffd6d6;
      }
      #${PANEL_ID} .grab160-danger-button:hover {
        background: rgba(255, 138, 138, 0.12);
        border-color: rgba(255, 138, 138, 0.52);
      }
      #${PANEL_ID} input,
      #${PANEL_ID} select {
        width: 100%;
        min-width: 0;
        min-height: 40px;
        border: 1px solid rgba(188, 224, 217, 0.16);
        border-radius: 7px;
        padding: 7px 9px;
        background: #17272e;
        color: #f5fffc;
        box-shadow: 0 1px 0 rgba(255, 255, 255, 0.03) inset;
      }
      #${PANEL_ID} input::placeholder {
        color: #9ab3b0;
      }
      #${PANEL_ID} input[type="checkbox"] {
        width: 16px;
        min-width: 16px;
        height: 16px;
        min-height: 16px;
        padding: 0;
        accent-color: #4fd1bd;
      }
      #${PANEL_ID} label {
        color: #cfe0dd;
      }
      #${PANEL_ID} .grab160-row {
        display: flex;
        gap: 8px;
        align-items: center;
      }
      #${PANEL_ID} .grab160-row > * { flex: 1; min-width: 0; }
      #${PANEL_ID} .grab160-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 10px;
      }
      #${PANEL_ID} .grab160-grid-3 {
        grid-template-columns: repeat(3, minmax(0, 1fr));
      }
      #${PANEL_ID} .grab160-grid-1 {
        grid-template-columns: 1fr;
      }
      #${PANEL_ID} .grab160-buttons {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
      }
      #${PANEL_ID} .grab160-buttons button {
        flex: 1 1 auto;
      }
      #${PANEL_ID} .grab160-actionbar {
        display: grid;
        grid-template-columns: 3fr 2fr;
        gap: 8px;
      }
      #${PANEL_ID} .grab160-actionbar button {
        padding-left: 8px;
        padding-right: 8px;
      }
      #${PANEL_ID} .grab160-watch {
        border: 1px solid rgba(188, 224, 217, 0.12);
        border-radius: 9px;
        background: #13242b;
        padding: 11px;
      }
      #${PANEL_ID} .grab160-nav {
        display: grid;
        grid-template-columns: repeat(4, minmax(0, 1fr));
        gap: 4px;
        padding-bottom: 8px;
        border-bottom: 1px solid #30454a;
      }
      #${PANEL_ID} .grab160-nav button {
        min-height: 36px;
        background: transparent;
        border-color: transparent;
        color: #b3c9c5;
      }
      #${PANEL_ID} .grab160-nav button:is([aria-current="page"], [aria-expanded="true"]) {
        background: #1e393e;
        color: #9af2de;
      }
      #${PANEL_ID} button:disabled {
        opacity: .5;
        cursor: default;
      }
      #${PANEL_ID} [data-diagnostics]:not([hidden]) {
        white-space: pre-line;
        border-left: 2px solid #69cbbb;
        padding-left: 10px;
      }
      #${PANEL_ID} .grab160-watch-grid {
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: 8px;
      }
      #${PANEL_ID} .grab160-watch-card {
        min-width: 0;
        border: 1px solid rgba(188, 224, 217, 0.10);
        border-radius: 8px;
        background: rgba(188, 224, 217, 0.05);
        padding: 8px;
      }
      #${PANEL_ID} .grab160-watch-card span,
      #${PANEL_ID} .grab160-field-note {
        display: block;
        color: #8ea7a5;
        font-size: 11px;
        font-weight: 600;
      }
      #${PANEL_ID} .grab160-watch-card strong {
        display: block;
        margin-top: 2px;
        color: #f5fffc;
        font-size: 16px;
        overflow-wrap: anywhere;
        font-variant-numeric: tabular-nums;
        line-height: 1.2;
      }
      #${PANEL_ID} .grab160-watch-card-primary strong {
        color: #9af2de;
        font-size: 17px;
      }
      #${PANEL_ID} .grab160-summary {
        display: grid;
        gap: 3px;
        overflow-wrap: anywhere;
      }
      #${PANEL_ID} .grab160-muted { color: #8ea7a5; }
      #${PANEL_ID} .grab160-danger-text { color: #ffb4b4 !important; }
      #${PANEL_ID} .grab160-status {
        display: block;
        position: static;
        width: auto;
        height: auto;
        padding: 0;
        margin: 0;
        line-height: inherit;
        pointer-events: none;
        font-weight: 700;
      }
      #${PANEL_ID} .grab160-status-warn { color: #f6c453; }
      #${PANEL_ID} .grab160-status-error { color: #ff8a8a; }
      #${PANEL_ID} .grab160-status-success { color: #7de3a6; }
      #${PANEL_ID} .grab160-section {
        border: 1px solid rgba(188, 224, 217, 0.12);
        border-radius: 9px;
        background: rgba(188, 224, 217, 0.04);
        overflow: hidden;
      }
      #${PANEL_ID} [data-settings-view] > * + * {
        margin-top: 10px;
      }
      #${PANEL_ID} summary {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        min-height: 40px;
        padding: 9px 11px;
        color: #f5fffc;
        cursor: pointer;
        font-weight: 750;
        list-style: none;
      }
      #${PANEL_ID} summary::-webkit-details-marker {
        display: none;
      }
      #${PANEL_ID} summary::after {
        content: "+";
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 20px;
        height: 20px;
        border-radius: 999px;
        background: rgba(188, 224, 217, 0.08);
        color: #8ea7a5;
        font-weight: 800;
      }
      #${PANEL_ID} details[open] summary::after {
        content: "-";
      }
      #${PANEL_ID} .grab160-section-body {
        display: grid;
        gap: 10px;
        padding: 0 11px 11px;
      }
      #${PANEL_ID} .grab160-field {
        min-width: 0;
        display: grid;
        gap: 5px;
      }
      #${PANEL_ID} .grab160-label-text {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        color: #cfe0dd;
        font-size: 12px;
        font-weight: 700;
      }
      #${PANEL_ID} .grab160-help {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 17px;
        height: 17px;
        border-radius: 999px;
        border: 1px solid rgba(116, 211, 197, 0.32);
        color: #9af2de;
        font-size: 11px;
        font-weight: 850;
        cursor: help;
      }
      #${PANEL_TOOLTIP_ID} {
        position: fixed;
        z-index: 1000000;
        display: none;
        max-width: min(300px, calc(100vw - 24px));
        border: 1px solid rgba(116, 211, 197, 0.42);
        border-radius: 8px;
        background: #f5fffc;
        color: #0d2328;
        box-shadow:
          0 0 0 1px rgba(2, 12, 18, 0.06),
          0 14px 30px rgba(2, 12, 18, 0.28);
        padding: 8px 10px;
        font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        font-size: 12px;
        font-weight: 650;
        line-height: 1.45;
        pointer-events: none;
        opacity: 0;
        transform: translateY(2px);
        transition:
          opacity 120ms cubic-bezier(0.23, 1, 0.32, 1),
          transform 120ms cubic-bezier(0.23, 1, 0.32, 1);
      }
      #${PANEL_TOOLTIP_ID}.grab160-tooltip-visible {
        opacity: 1;
        transform: translateY(0);
      }
      #${PANEL_ID} .grab160-check {
        display: flex;
        align-items: center;
        min-height: 40px;
        gap: 8px;
        border: 1px solid rgba(188, 224, 217, 0.10);
        border-radius: 8px;
        background: rgba(188, 224, 217, 0.04);
        padding: 7px 9px;
      }
      #${PANEL_ID} .grab160-chip-row {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
      }
      #${PANEL_ID} .grab160-chip {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        min-height: 40px;
        border: 1px solid rgba(188, 224, 217, 0.10);
        border-radius: 999px;
        background: rgba(188, 224, 217, 0.04);
        padding: 5px 9px;
        white-space: nowrap;
      }
      #${PANEL_ID} .grab160-hour-list {
        display: grid;
        gap: 7px;
      }
      #${PANEL_ID} .grab160-hour-row {
        display: grid;
        grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto;
        gap: 8px;
        align-items: center;
      }
      #${PANEL_ID} .grab160-range-field .grab160-row {
        gap: 8px;
      }
      #${PANEL_ID} .grab160-warning-box {
        border: 1px solid rgba(246, 196, 83, 0.24);
        border-radius: 8px;
        background: rgba(246, 196, 83, 0.08);
        color: #f8df9b;
        padding: 8px 9px;
        font-size: 12px;
      }
      #${PANEL_ID} .grab160-log {
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        border: 1px solid rgba(188, 224, 217, 0.12);
        border-radius: 8px;
        background: #0d181d;
        color: #bdd7d3;
        padding: 9px;
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 11px;
        line-height: 1.55;
      }
      @media (max-width: 520px) {
        #${PANEL_ID} {
          width: calc(100vw - 24px) !important;
        }
        #${PANEL_ID} .grab160-watch-grid {
          grid-template-columns: repeat(2, minmax(0, 1fr));
        }
        #${PANEL_ID} .grab160-grid,
        #${PANEL_ID} .grab160-grid-3 {
          grid-template-columns: 1fr;
        }
      }
      @media (prefers-reduced-motion: reduce) {
        #${PANEL_ID} button {
          transition: none;
        }
        #${PANEL_ID} button:active {
          transform: none;
        }
      }
    `;
    document.documentElement.appendChild(style);
    document.documentElement.appendChild(panel);
    applyPanelPosition(panel, readPanelPosition());
    installPanelDragging(panel, panel.querySelector(".grab160-title"));
    globalThis.addEventListener('resize', () => fitPanelToViewport(panel));
    return panel;
  }

  function htmlEscape(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderHelp(text) {
    return `<span class="grab160-help" data-help="${htmlEscape(text)}" aria-label="${htmlEscape(
      text,
    )}" tabindex="0">?</span>`;
  }

  function ensurePanelTooltip() {
    let tooltip = document.getElementById(PANEL_TOOLTIP_ID);
    if (tooltip) {
      return tooltip;
    }
    tooltip = document.createElement("div");
    tooltip.id = PANEL_TOOLTIP_ID;
    tooltip.setAttribute("role", "tooltip");
    document.documentElement.appendChild(tooltip);
    return tooltip;
  }

  function positionPanelTooltip(trigger, tooltip) {
    const margin = 10;
    const gap = 10;
    const triggerRect = trigger.getBoundingClientRect();
    const tooltipWidth = tooltip.offsetWidth || 260;
    const tooltipHeight = tooltip.offsetHeight || 40;
    let left = triggerRect.right + gap;
    if (left + tooltipWidth + margin > globalThis.innerWidth) {
      left = triggerRect.left - tooltipWidth - gap;
    }
    left = Math.max(margin, Math.min(left, globalThis.innerWidth - tooltipWidth - margin));
    const centeredTop = triggerRect.top + triggerRect.height / 2 - tooltipHeight / 2;
    const top = Math.max(
      margin,
      Math.min(centeredTop, globalThis.innerHeight - tooltipHeight - margin),
    );
    tooltip.style.left = `${Math.round(left)}px`;
    tooltip.style.top = `${Math.round(top)}px`;
  }

  function showPanelTooltip(trigger) {
    const text = trigger.getAttribute("data-help");
    if (!text) {
      return;
    }
    const tooltip = ensurePanelTooltip();
    tooltip.textContent = text;
    tooltip.style.display = "block";
    trigger.setAttribute("aria-describedby", PANEL_TOOLTIP_ID);
    positionPanelTooltip(trigger, tooltip);
    globalThis.requestAnimationFrame?.(() => {
      tooltip.classList.add("grab160-tooltip-visible");
    });
    if (!globalThis.requestAnimationFrame) {
      tooltip.classList.add("grab160-tooltip-visible");
    }
  }

  function hidePanelTooltip(trigger = null) {
    const tooltip = document.getElementById(PANEL_TOOLTIP_ID);
    if (!tooltip?.classList || !tooltip?.style) {
      return;
    }
    tooltip.classList.remove("grab160-tooltip-visible");
    tooltip.style.display = "none";
    trigger?.removeAttribute("aria-describedby");
  }

  function installPanelTooltips(container) {
    if (!container?.querySelectorAll) {
      return;
    }
    container.querySelectorAll(".grab160-help").forEach((trigger) => {
      if (trigger.dataset.tooltipInstalled === "1") {
        return;
      }
      trigger.dataset.tooltipInstalled = "1";
      trigger.addEventListener("pointerenter", () => showPanelTooltip(trigger));
      trigger.addEventListener("pointermove", () => {
        const tooltip = document.getElementById(PANEL_TOOLTIP_ID);
        if (tooltip?.classList.contains("grab160-tooltip-visible")) {
          positionPanelTooltip(trigger, tooltip);
        }
      });
      trigger.addEventListener("pointerleave", () => hidePanelTooltip(trigger));
      trigger.addEventListener("focus", () => showPanelTooltip(trigger));
      trigger.addEventListener("blur", () => hidePanelTooltip(trigger));
      trigger.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          hidePanelTooltip(trigger);
          trigger.blur();
        }
      });
    });
  }

  function renderLabelText(label, helpText = "") {
    return `<span class="grab160-label-text"><span>${htmlEscape(label)}</span>${
      helpText ? renderHelp(helpText) : ""
    }</span>`;
  }

  function renderField(label, helpText, inputHtml) {
    return `<label class="grab160-field">${renderLabelText(label, helpText)}${inputHtml}</label>`;
  }

  function renderCheck(path, label, checked, helpText) {
    return `<label class="grab160-check"><input data-setting="${path}" type="checkbox" ${
      checked ? "checked" : ""
    }><span>${htmlEscape(label)}</span>${renderHelp(helpText)}</label>`;
  }

  function renderPanel() {
    const panel = createPanel();
    const body = panel.querySelector(".grab160-body");
    const state = readState();
    const settings = readSettings();
    const extensionAvailable = hasExtensionStorage();
    hidePanelTooltip();
    const view = state.activeView;
    let pending = [];
    if (view === "main" && extensionAvailable && state.outcome === "OUTCOME_UNKNOWN") {
      try { pending = readJournal().attempts.filter(r => UNRESOLVED.has(r.state)); }
      catch (_) { /* Self-check reports an unreadable journal. */ }
    }
    const record = pending[0];
    body.innerHTML = `
      ${extensionAvailable ? "" : `<div class="grab160-warning-box" role="status">${DIAGNOSTIC_MESSAGES.extension_storage_required}</div>`}
      <div class="grab160-actionbar">
        <button class="grab160-primary-button" type="button" data-action="start" ${extensionAvailable ? "" : "disabled"}>开始</button>
        <button type="button" data-action="stop" ${extensionAvailable ? "" : "disabled"}>停止</button>
      </div>
      <nav class="grab160-nav" aria-label="值守面板">
        ${[["main", "概览"], ["settings", "设置"], ["logs", "日志"]].map(([key, label]) =>
          `<button type="button" data-action="${key}" ${view === key ? 'aria-current="page"' : ""}>${label}</button>`
        ).join("")}
        <button type="button" data-action="diagnostics" aria-expanded="false" aria-controls="${PANEL_ID}-diagnostics">自检</button>
      </nav>
      <div id="${PANEL_ID}-diagnostics" data-diagnostics hidden role="status"></div>
      ${view === "main" ? `<div class="grab160-watch">
        <div class="grab160-watch-grid">
          <div class="grab160-watch-card grab160-watch-card-primary"><span>提交结果</span><strong data-panel-running></strong></div>
          <div class="grab160-watch-card"><span>提交方式</span><strong data-panel-auto-submit></strong></div>
          <div class="grab160-watch-card"><span>医生目标</span><strong data-panel-target></strong></div>
          <div class="grab160-watch-card"><span>运行阶段</span><strong data-panel-phase-label></strong></div>
          <div class="grab160-watch-card"><span>排班查询次数</span><strong data-panel-attempts></strong></div>
          <div class="grab160-watch-card"><span>登录中断次数</span><strong data-panel-recovery-attempts></strong></div>
        </div>
      </div>` : ""}
      ${view === "settings" ? renderSettingsView(settings) : ""}
      <div class="grab160-summary" role="status">
        <span class="grab160-status" data-panel-summary-message></span>
        <span class="grab160-muted" data-panel-summary-detail></span>
      </div>
      ${record ? `<section class="grab160-warning-box" aria-label="核对未决预约">
        <strong>待核对预约（${pending.length} 笔）</strong>
        <div>提交时间 ${htmlEscape(new Date(record.created_at).toLocaleString("zh-CN"))}</div>
        <div>记录 <code>${htmlEscape(record.attempt_id)}</code></div>
        <div class="grab160-buttons">
          <button type="button" data-action="resolve-booked">核对：已预约</button>
          <button type="button" data-action="resolve-not-booked">核对：未预约</button>
        </div>
      </section>` : ""}
      ${view === "logs" ? renderLogsView(state, settings) : ""}
      ${extensionAvailable ? `<details class="grab160-section"><summary>运行维护</summary>
        <div class="grab160-section-body"><div class="grab160-buttons">
          <button type="button" data-action="reset-state">重置运行状态</button>
          <button class="grab160-danger-button" type="button" data-action="revoke-consent">撤销授权</button>
        </div></div>
      </details>
      <details class="grab160-section"><summary>本机人工 canary</summary>
        <div class="grab160-section-body">
          <div>先保存就诊人、日期和时段。在医生页完成 readonly，再在同一标签页打开匹配的预约页。</div>
          <button type="button" data-canary-arm>启用 canary 限制</button>
          <label>验证层级<select data-canary-level><option value="readonly">readonly</option><option value="prepare">prepare</option><option value="submit">submit</option></select></label>
          <label><input type="checkbox" data-canary-e2e> LIVE_E2E=1</label>
          <label><input type="checkbox" data-canary-booking> LIVE_BOOKING=1</label>
          <button type="button" data-canary-run>运行并人工确认</button>
          <div>默认最多查询 3 次，限时 120 秒。没有号源时结果为 inconclusive。结束后关闭此标签页。</div>
        </div>
      </details>` : ""}
    `;
    updatePanelStatus(body, state, settings);
    body.querySelector('[data-canary-arm]')?.addEventListener("click", armCanary);
    body.querySelector('[data-canary-run]')?.addEventListener("click", () => { void runCanaryFromPanel(body).catch(() => globalThis.alert('Canary stopped; inspect original site manually.')); });
    body.querySelector('[data-action="revoke-consent"]')?.addEventListener("click", revokeConsent);
    body.querySelector('[data-action="resolve-booked"]')?.addEventListener("click", () => resolvePending(true, record.attempt_id));
    body.querySelector('[data-action="resolve-not-booked"]')?.addEventListener("click", () => resolvePending(false, record.attempt_id));
    body.querySelector('[data-action="start"]')?.addEventListener("click", startRun);
    body.querySelector('[data-action="stop"]')?.addEventListener("click", () => stopRun());
    body.querySelector('[data-action="main"]')?.addEventListener("click", () => setActiveView("main"));
    body
      .querySelector('[data-action="settings"]')
      ?.addEventListener("click", () => setActiveView("settings"));
    body.querySelector('[data-action="logs"]')?.addEventListener("click", () => setActiveView("logs"));
    body.querySelector('[data-action="diagnostics"]')?.addEventListener('click', (event) => {
      const output = body.querySelector('[data-diagnostics]');
      output.hidden = !output.hidden;
      event.currentTarget.setAttribute('aria-expanded', String(!output.hidden));
      if (output.hidden) return;
      const report = diagnosticSnapshot();
      output.textContent = '本机自检（不发起网络请求）：\n' + report.checks.map(c => `${c.status === 'blocked' ? '需处理' : c.status === 'warning' ? '待验证' : '通过'}：${DIAGNOSTIC_MESSAGES[c.code]}`).join('\n');
      fitPanelToViewport(panel);
    });
    body
      .querySelector('[data-action="reset-state"]')
      ?.addEventListener("click", resetRuntimeState);
    installPanelTooltips(body);
    if (state.activeView === "settings") {
      wireSettingsView(body, settings);
    }
    // Restored coordinates must also fit after the body grows or changes view.
    fitPanelToViewport(panel);
  }

  function renderHourRow(range) {
    const [start, end] = range.split("-");
    return `<div class="grab160-hour-row" data-hour-row>
      <input type="time" step="1800" aria-label="时段开始" value="${htmlEscape(start)}">
      <input type="time" step="1800" aria-label="时段结束" value="${htmlEscape(end)}">
      <button type="button" data-remove-hour>移除</button>
    </div>`;
  }

  function renderSettingsView(settings) {
    if (!hasExtensionStorage()) return "";
    const dayLabels = { am: "上午", pm: "下午", em: "夜间" };
    return `
      <div data-settings-view>
        <details class="grab160-section" open>
          <summary><span>就诊人与地址</span><span class="grab160-field-note">预约页填表</span></summary>
          <div class="grab160-section-body">
            <div class="grab160-grid">
              ${renderField(
                "就诊人 ID",
                "指定就诊人 ID。为空时，如果预约页只有一个明确就诊人，脚本会自动选择；多个候选时需要填 ID 或标签。",
                `<input data-setting="member.memberId" type="password" value="${htmlEscape(
                  settings.member.memberId ?? "",
                )}">`,
              )}
              ${renderField(
                "就诊人显示名称",
                "按就诊人显示文字精确匹配；多个候选时须填写 memberId。",
                `<input data-setting="member.memberLabel" value="${htmlEscape(
                  settings.member.memberLabel ?? "",
                )}">`,
              )}
            </div>
            ${renderCheck(
              "member.show",
              "显示就诊人 ID",
              false,
              "临时显示上方就诊人 ID，重新打开设置时恢复隐藏。",
            )}
            <div class="grab160-grid grab160-grid-3">
              ${renderField(
                "省份",
                "填写完整省份名称或地区 ID；已有值或成员资料与配置冲突时交人工。",
                `<input data-setting="address.province" value="${htmlEscape(
                  settings.address.province ?? "",
                )}">`,
              )}
              ${renderField(
                "城市",
                "填写完整城市名称或地区 ID；留空保留站点或成员资料已有值。",
                `<input data-setting="address.city" value="${htmlEscape(
                  settings.address.city ?? "",
                )}">`,
              )}
              ${renderField(
                "区县",
                "填写完整区县名称或地区 ID；留空保留站点或成员资料已有值。",
                `<input data-setting="address.area" value="${htmlEscape(
                  settings.address.area ?? "",
                )}">`,
              )}
            </div>
            ${renderField(
              "详细地址",
              "预约页要求填写详细地址时使用。若就诊人资料已有详细地址，会优先复用资料值。",
              `<input data-setting="address.detail" value="${htmlEscape(
                settings.address.detail ?? "",
              )}">`,
            )}
          </div>
        </details>

        <details class="grab160-section" open>
          <summary><span>排班与时间</span><span class="grab160-field-note">日期与时段</span></summary>
          <div class="grab160-section-body">
            ${renderCheck(
              "runtime.autoStart",
              "打开页面时启动",
              settings.runtime.autoStart,
              "加载或刷新页面时自动开始；本机人工 canary 前关闭。已有未决提交或 canary 限制仍会阻止自动开始。",
            )}
            <div class="grab160-grid">
              ${renderField(
                "计划启动时间",
                "按下方时区输入；为空立即开始。迟到超过宽限期需要人工确认。",
                `<input data-setting="runtime.startAt" type="datetime-local" step="0.001" value="${htmlEscape(
                  startAtInputValue(settings.runtime.startAt, settings.schedule.timezone),
                )}">`,
              )}
              ${renderField("时区", "IANA 时区，如 Asia/Shanghai。查询默认日期也按此时区计算。",
                `<input data-setting="schedule.timezone" value="${htmlEscape(settings.schedule.timezone)}">`)}
              ${renderField("启动宽限（秒）", "迟到不超过此值仍开始；默认 30 秒。",
                `<input data-setting="schedule.lateStartGraceSeconds" type="number" min="0" value="${settings.schedule.lateStartGraceSeconds}">`)}
              ${renderField(
                "排班起始日期",
                "从所选日期开始查询排班。留空时按设置的时区取当天。",
                `<input data-setting="filters.startDate" type="date" value="${htmlEscape(
                  settings.filters.startDate ?? "",
                )}">`,
              )}
            </div>
            <div class="grab160-field">
              ${renderLabelText("星期", "只提交选中星期的号源；全不选表示星期不限。")}
              <div class="grab160-chip-row">${[1, 2, 3, 4, 5, 6, 7]
                .map(
                  (day) =>
                    `<label class="grab160-chip"><input data-week="${day}" type="checkbox" ${
                      settings.filters.weeks.includes(day) ? "checked" : ""
                    }>周${"一二三四五六日"[day - 1]}</label>`,
                )
                .join("")}</div>
            </div>
            <div class="grab160-field">
              ${renderLabelText("出诊时段", "可选上午、下午、夜间。留空时查询全部出诊时段。")}
              <div class="grab160-chip-row">${["am", "pm", "em"]
                .map(
                  (day) =>
                    `<label class="grab160-chip"><input data-period="${day}" type="checkbox" ${
                      settings.filters.days.includes(day) ? "checked" : ""
                    }>${dayLabels[day]}</label>`,
                )
                .join("")}</div>
            </div>
            <div class="grab160-field">
              ${renderLabelText(
                "具体时段",
                "只提交落在这些具体时间范围内的号源，固定半小时粒度；为空表示具体时间不限。",
              )}
              <div class="grab160-hour-list" data-hours>${settings.filters.hours.map(renderHourRow).join("")}</div>
              <button type="button" data-add-hour>添加时段</button>
            </div>
          </div>
        </details>

        <details class="grab160-section" open>
          <summary><span>提交设置</span><span class="grab160-field-note">方式与就诊资料</span></summary>
          <div class="grab160-section-body">
            <div class="grab160-warning-box">自动模式须经你授权，才会点击一次最终提交。结果待核对时，请查看原站预约记录。</div>
            ${renderField("提交方式", "自动模式仍须明确授权；人工模式只准备表单。", `<select data-setting="booking.submitMode"><option value="auto" ${settings.booking.submitMode === "auto" ? "selected" : ""}>授权后自动提交</option><option value="manual_confirm" ${settings.booking.submitMode === "manual_confirm" ? "selected" : ""}>人工确认</option></select>`)}
            ${renderField(
              "病情描述",
              "仅填写真实病情；为空时保留站点已有值，冲突或缺必填值交人工。",
              `<input data-setting="booking.diseaseDescription" value="${htmlEscape(
                settings.booking.diseaseDescription ?? "",
              )}">`,
            )}
            ${renderField(
              "就诊卡号",
              "仅使用真实就诊卡；留空等待站点查询，证件号不会被复制为卡号。",
              `<input data-setting="booking.clinicCard" type="password" value="${htmlEscape(settings.booking.clinicCard ?? "")}">`,
            )}
            ${renderField(
              "表单准备次数上限",
              "仅提交前准备重试，最多三次；进入提交边界后不再重试。",
              `<input data-setting="booking.maxPreSubmitAttempts" type="number" min="1" max="3" value="${settings.booking.maxPreSubmitAttempts}">`,
            )}
          </div>
        </details>

        <details class="grab160-section">
          <summary><span>高级设置</span><span class="grab160-field-note">等待、登录与日志</span></summary>
          <div class="grab160-section-body">
            <div class="grab160-grid">
              ${renderRangeInputs(
                "轮询间隔 ms",
                "pacing.pollMs",
                settings.pacing.pollMs,
                3000,
                "两次排班查询之间的等待范围，最短为 3 秒。",
              )}
              ${renderRangeInputs(
                "页面动作 ms",
                "pacing.pageActionMs",
                settings.pacing.pageActionMs,
                0,
                "页面操作之间的等待范围。",
              )}
              ${renderRangeInputs(
                "提交稳定 ms",
                "pacing.bookingSubmitSettleMs",
                settings.pacing.bookingSubmitSettleMs,
                500,
                "提交预约前等待预约页初始化稳定的时间，只在医生页自动跳转到预约页后生效。",
              )}
              ${renderRangeInputs(
                "限频冷却 ms",
                "pacing.rateLimitCooldownMs",
                settings.pacing.rateLimitCooldownMs,
                15000,
                "收到限频提示后至少等待所选时长，站点要求更久时按站点要求等待。",
              )}
            </div>
            ${renderCheck(
              "session.recoveryEnabled",
              "记录登录中断",
              settings.session.recoveryEnabled,
              "登录过期时暂停。开启后记录中断次数，请手动登录并重新开始。",
            )}
            <div class="grab160-grid">
              ${renderField(
                "登录中断计数上限",
                "连续登录中断最多记录到这个数值。排班查询成功后归零。",
                `<input data-setting="session.recoveryMaxAttempts" type="number" min="0" value="${settings.session.recoveryMaxAttempts}">`,
              )}
              ${renderField(
                "日志级别",
                "选择面板和控制台显示的最低日志级别。",
                `<select data-setting="logging.level">${LOG_LEVELS.map(
                  (level) =>
                    `<option value="${level}" ${
                      level === settings.logging.level ? "selected" : ""
                    }>${level}</option>`,
                ).join("")}</select>`,
              )}
            </div>
          </div>
        </details>
        <div class="grab160-buttons">
          <button class="grab160-primary-button" type="button" data-save-settings>保存设置</button>
          <button type="button" data-reset-settings>恢复默认设置</button>
        </div>
      </div>
    `;
  }

  function renderRangeInputs(label, path, value, min = 0, helpText = "") {
    return `<label class="grab160-field grab160-range-field">${renderLabelText(
      label,
      helpText,
    )}<span class="grab160-row"><input data-range="${path}" data-range-index="0" type="number" min="${min}" value="${value[0]}" aria-label="${htmlEscape(
      `${label} min`,
    )}"><input data-range="${path}" data-range-index="1" type="number" min="${min}" value="${
      value[1]
    }" aria-label="${htmlEscape(`${label} max`)}"></span></label>`;
  }

  function renderLogsView(state, settings) {
    const logs = (state.logs ?? []).filter((entry) => shouldLog(entry.level, settings));
    return `<div class="grab160-log">${htmlEscape(
      logs.length
        ? logs
            .map(
              (entry) =>
                `[${entry.ts}] ${entry.level.toUpperCase()} ${entry.message} ${entry.detail}`,
            )
            .join("\n")
        : "暂无日志",
    )}</div>`;
  }

  function setByPath(target, path, value) {
    const parts = path.split(".");
    let cursor = target;
    for (const part of parts.slice(0, -1)) {
      cursor[part] = cursor[part] ?? {};
      cursor = cursor[part];
    }
    cursor[parts[parts.length - 1]] = value;
  }

  function readSettingInput(container, path, fallback = "") {
    const input = container.querySelector(`[data-setting="${path}"]`);
    if (!input) {
      return fallback;
    }
    if (input.type === "checkbox") {
      return input.checked;
    }
    return input.value;
  }

  function collectSettingsFromPanel(container, previous) {
    const next = clone(previous);
    next.runtime.autoStart = readSettingInput(container, "runtime.autoStart", previous.runtime.autoStart);
    for (const path of [
      "member.memberId",
      "member.memberLabel",
      "address.province",
      "address.city",
      "address.area",
      "address.detail",
      "filters.startDate",
      "runtime.startAt",
      "schedule.timezone",
      "schedule.lateStartGraceSeconds",
      "booking.submitMode",
      "booking.diseaseDescription",
      "booking.clinicCard",
      "booking.maxPreSubmitAttempts",
      "session.recoveryEnabled",
      "session.recoveryMaxAttempts",
      "logging.level",
    ]) {
      setByPath(next, path, readSettingInput(container, path));
    }
    next.filters.weeks = Array.from(container.querySelectorAll("[data-week]:checked")).map(
      (input) => Number(input.dataset.week),
    );
    next.filters.days = Array.from(container.querySelectorAll("[data-period]:checked")).map(
      (input) => input.dataset.period,
    );
    next.filters.hours = Array.from(container.querySelectorAll("[data-hour-row]"))
      .map((row) => {
        const inputs = row.querySelectorAll("input");
        return `${inputs[0].value}-${inputs[1].value}`;
      })
      .filter((value) => value !== "-");
    for (const path of [
      "pacing.pollMs",
      "pacing.pageActionMs",
      "pacing.bookingSubmitSettleMs",
      "pacing.rateLimitCooldownMs",
    ]) {
      const values = Array.from(container.querySelectorAll(`[data-range="${path}"]`))
        .sort((a, b) => Number(a.dataset.rangeIndex) - Number(b.dataset.rangeIndex))
        .map((input) => Number(input.value));
      setByPath(next, path, values);
    }
    // Preserve an explicit instant when the displayed wall time is unchanged,
    // including an offset-disambiguated DST fold and subsecond precision.
    if (next.schedule.timezone === previous.schedule.timezone &&
        normalizeStartAtValue(next.runtime.startAt, "UTC") ===
        normalizeStartAtValue(startAtInputValue(previous.runtime.startAt, previous.schedule.timezone), "UTC")) {
      next.runtime.startAt = previous.runtime.startAt;
    }
    next.runtime.startBlocked = false;
    return normalizeSettings(next);
  }

  function wireSettingsView(body, settings) {
    const memberInput = body.querySelector('[data-setting="member.memberId"]');
    body.querySelector('[data-setting="member.show"]')?.addEventListener("change", (event) => {
      memberInput.type = event.target.checked ? "text" : "password";
    });
    const hours = body.querySelector("[data-hours]");
    body.querySelector("[data-add-hour]")?.addEventListener("click", () => {
      hours.insertAdjacentHTML("beforeend", renderHourRow("08:00-09:00"));
      hours.lastElementChild.querySelector("input").focus();
    });
    hours?.addEventListener("click", (event) => {
      event.target.closest("[data-remove-hour]")?.closest("[data-hour-row]")?.remove();
    });
    body.querySelector("[data-save-settings]")?.addEventListener("click", () => {
      try {
        const next = collectSettingsFromPanel(body, settings);
        writeSettings(next);
        setSummary("info", "Settings saved.", "", { force: true });
      } catch (error) {
        setSummary("error", "Settings validation failed.", error.message);
      }
    });
    body.querySelector("[data-reset-settings]")?.addEventListener("click", () => {
      try {
        resetSettings();
        setSummary("info", "Settings reset to defaults.", "", { force: true });
      } catch (_) {
        setSummary("error", "Saved settings require manual correction.", "");
      }
    });
  }

  function bootstrapController(controllerId = null) {
    renderPanel();
    if (!hasExtensionStorage() || canaryLatched()) return;
    const doctorTarget = parseDoctorPageUrl(location.href);
    if (doctorTarget) {
      const claimedControllerId = controllerId || claimPageController("doctor");
      if (!claimedControllerId) {
        return;
      }
      void runDoctorPageController(claimedControllerId).catch((error) => {
        stopRun("Userscript failed; manual action required.");
      });
      return;
    }
    const bookingTarget = parseBookingUrl(location.href);
    if (bookingTarget) {
      const claimedControllerId = controllerId || claimPageController("booking");
      if (!claimedControllerId) {
        return;
      }
      void runBookingPageController(claimedControllerId).catch((error) => {
        stopRun("Userscript failed; manual action required.");
      });
      return;
    }
    setSummary(
      "warn",
      "This userscript only supports 91160 doctor detail and ystep1 pages.",
      location.href,
    );
  }

  globalThis.__GRAB160_CANARY__ = { run: runCanary };

  if (DISABLE_AUTO_START || globalThis.__GRAB160_ENABLE_TEST_HOOKS__ === true) {
    globalThis.__GRAB160_DOCTOR_POLLER_TEST_HOOKS__ = {
      diagnosticSnapshot,
      runCanary, armCanary, runCanaryFromPanel, CANARY_KEY,
      LEADER_LOCK, JOURNAL_LOCK, ownsBrowserLeader, withBrowserLeader, releaseBrowserLeader, pauseForLeaderLoss,
      runDoctorPageController, runBookingPageController, ensureSubmissionConsent, revokeConsent, writeSettings, readSettings,
      JOURNAL_KEY, readJournal, writeJournal: (journal) => withJournalLock(() => writeJournal(journal)), submissionBlocked, beginAttempt, finishAttempt, submitTransaction, resolvePending, startRun, stopRun, resetRuntimeState,
      appendLog,
      setSummary,
      panelPhase,
      readState,
      writeState,
      safeLogDetail,
      CONFIG_DEFAULTS,
      SETTINGS_KEY,
      STATE_KEY,
      normalizeOptionalValue,
      normalizeSettings, normalizeStartAtValue, wallTimeValue, startAtInputValue, collectSettingsFromPanel, scheduleDate, waitUntilStartAt,
      normalizeHourValue,
      normalizeHours,
      readCookieValue,
      resolveCurrentUserKey,
      findCurrentUserKey,
      buildUrlWithParams,
      fetchJsonInsidePage, classifySchedule, retryAfterMs, readResponse, waitReadDelay, handleReadFailure,
      makeControllerId,
      isControllerActive,
      claimPageController,
      prepareManualControllerStart,
      parseDoctorPageUrl,
      parseBookingUrl,
      buildDoctorUrl,
      buildBookingUrl,
      resolveTargetFromSnapshot,
      parseDoctorSchedulePayload,
      filterSlots,
      pickNextSlot,
      extractRateLimitMessage,
      chooseAppointmentOption,
      appointmentKey,
      parseBookingFormState,
      scheduleRecordDates, readBookingSnapshot, decideBookingPreparation, applyBookingDecision, selectionReady,
      readBookingFormReadiness,
      prepareBookingFormForSubmit,
      resolveBookingSubmitSettleMs,
      waitForBookingSubmitSettle,
      findSubmitControl,
      triggerSubmitControl,
      markSubmitInProgress: (...args) => withBrowserLeader(() => markSubmitInProgress(...args)),
      resolveMemberSelection,
      inspectBookingPage,
    };
  }

  if (DISABLE_AUTO_START) {
    return;
  }

  if (hasExtensionStorage() && !submissionBlocked() && readSettings().runtime.autoStart && !readState().running) {
    patchState((state) => ({ ...state, running: true }));
  }
  bootstrapController();
})();

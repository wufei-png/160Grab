import pytest
from loguru import logger
from pydantic import ValidationError

from grab.utils.config_loader import load_config


@pytest.mark.parametrize("source", ["", "null", "false", "[]", "0", "''"])
def test_default_config_requires_an_explicit_mapping(tmp_path, source):
    path = tmp_path / "config.yaml"
    path.write_text(source)
    with pytest.raises(ValidationError):
        load_config(path)
    path.write_text("{}")
    assert load_config(path).enable_appoint is False


@pytest.mark.parametrize(
    "source",
    [
        "enable_appoint: true",
        'hours: ["23-25"]',
        'hours: ["24.5-23"]',
        'hours: ["09:30-09:00"]',
        'hours: ["18-18"]',
        "hours: 8",
        'sleep_time: "5-3"',
        'page_action_sleep_time: "-1"',
        'booking_retry_sleep_time: "later"',
        'rate_limit_sleep_time: "3000-"',
        'booking_strategy: "unknown"',
    ],
)
def test_invalid_run_settings_are_rejected_on_load(tmp_path, source):
    path = tmp_path / "config.yaml"
    path.write_text(source)
    with pytest.raises(ValidationError):
        load_config(path)


@pytest.mark.parametrize("strategy", ["auto", "unknown"])
def test_load_config_rejects_unsupported_auth_strategy(tmp_path, strategy):
    config_file = tmp_path / "config.yaml"
    config_file.write_text(f"auth:\n  strategy: {strategy}\n", encoding="utf-8")
    with pytest.raises(ValidationError):
        load_config(config_file)


def test_legacy_login_fields_warn_without_values_and_remain_readable(tmp_path):
    config_file = tmp_path / "config.yaml"
    config_file.write_text(
        "username: SYNTHETIC_LOGIN\npassword: SYNTHETIC_SECRET\n"
        "ocr:\n  base_url: https://ocr.invalid/SYNTHETIC_ENDPOINT\n",
        encoding="utf-8",
    )
    messages = []
    sink = logger.add(lambda message: messages.append(str(message)))
    try:
        config = load_config(config_file)
    finally:
        logger.remove(sink)
    assert config.username == "SYNTHETIC_LOGIN"
    assert config.password == "SYNTHETIC_SECRET"
    assert config.ocr.base_url == "https://ocr.invalid/SYNTHETIC_ENDPOINT"
    assert len(messages) == 3
    assert all("Deprecated top-level config field" in message for message in messages)
    assert all("SYNTHETIC" not in message for message in messages)
    assert all("ocr.invalid" not in message for message in messages)


def test_empty_legacy_fields_do_not_warn(tmp_path):
    config_file = tmp_path / "config.yaml"
    config_file.write_text("username: ''\npassword: ''\nocr: null\n", encoding="utf-8")
    messages = []
    sink = logger.add(lambda message: messages.append(str(message)))
    try:
        load_config(config_file)
    finally:
        logger.remove(sink)
    assert messages == []


def test_load_config_supports_manual_mode_defaults_and_filters(tmp_path):
    config_file = tmp_path / "config.yaml"
    config_file.write_text(
        """
member_id: "m1"
weeks: [1, 3, 5]
days: ["am"]
hours: ["8-9", "9.5-10", "9:30-10"]
sleep_time: "3000-5000"
brush_start_date: "2026-03-24"
enable_appoint: true
appoint_time: "2026-03-24 08:00:00"
booking_strategy: "page"
auth:
  strategy: "manual"
browser:
  stealth: false
  launch_persistent_context: false
  profile_name: "profile_7"
  profiles_root_dir: "~/custom-profiles"
  session_refresh_interval_seconds: 180
  session_recovery_max_attempts: 5
  session_recovery_cooldown_seconds: 12
logging:
  jsonl_dir: "~/logs"
  heartbeat_interval_seconds: 120
notifications:
  desktop: false
  rate_limit_threshold: 5
  webhook:
    url: "https://example.com/hook"
    timeout_seconds: 8
    headers:
      X-Test: "1"
""".strip()
    )

    config = load_config(config_file)

    assert config.member_id == "m1"
    assert config.hours == ["08:00-09:00", "09:30-10:00", "09:30-10:00"]
    assert config.sleep_time == "3000-5000"
    assert config.enable_appoint is True
    assert config.booking_strategy == "page"
    assert config.auth.strategy == "manual"
    assert config.browser.stealth is False
    assert config.browser.launch_persistent_context is False
    assert config.browser.profile_name == "profile_7"
    assert config.browser.profiles_root_dir == "~/custom-profiles"
    assert config.browser.session_refresh_interval_seconds == 180
    assert config.browser.session_recovery_max_attempts == 5
    assert config.browser.session_recovery_cooldown_seconds == 12
    assert config.logging.jsonl_dir == "~/logs"
    assert config.logging.heartbeat_interval_seconds == 120
    assert config.notifications.desktop is False
    assert config.notifications.rate_limit_threshold == 5
    assert config.notifications.webhook.url == "https://example.com/hook"
    assert config.notifications.webhook.timeout_seconds == 8
    assert config.notifications.webhook.headers == {"X-Test": "1"}


def test_load_config_allows_missing_member_id_for_prompted_selection(tmp_path):
    config_file = tmp_path / "config.yaml"
    config_file.write_text(
        """
weeks: [2]
days: ["pm"]
hours: []
auth:
  strategy: "manual"
""".strip()
    )

    config = load_config(config_file)

    assert config.member_id is None
    assert config.browser.stealth is True
    assert config.browser.launch_persistent_context is True
    assert config.browser.profile_name is None
    assert config.browser.profiles_root_dir == "~/.160grab/browser-profiles"
    assert config.browser.session_refresh_interval_seconds == 240
    assert config.browser.session_recovery_max_attempts == 3
    assert config.browser.session_recovery_cooldown_seconds == 30
    assert config.logging.jsonl_dir == "~/.160grab/logs"
    assert config.logging.heartbeat_interval_seconds == 300
    assert config.notifications.desktop is True
    assert config.notifications.rate_limit_threshold == 3
    assert config.notifications.webhook.url is None
    assert config.notifications.webhook.timeout_seconds == 5
    assert config.notifications.webhook.headers == {}


def test_load_config_rejects_invalid_hour_format(tmp_path):
    config_file = tmp_path / "config.yaml"
    config_file.write_text(
        """
hours: ["9.25-10"]
auth:
  strategy: "manual"
""".strip()
    )

    with pytest.raises(ValidationError):
        load_config(config_file)


def test_load_config_rejects_invalid_profile_name(tmp_path):
    config_file = tmp_path / "config.yaml"
    config_file.write_text(
        """
browser:
  profile_name: "bad name"
auth:
  strategy: "manual"
""".strip()
    )

    with pytest.raises(ValidationError):
        load_config(config_file)


def test_load_config_rejects_negative_session_refresh_interval(tmp_path):
    config_file = tmp_path / "config.yaml"
    config_file.write_text(
        """
browser:
  session_refresh_interval_seconds: -1
auth:
  strategy: "manual"
""".strip()
    )

    with pytest.raises(ValidationError):
        load_config(config_file)


def test_load_config_rejects_negative_session_recovery_max_attempts(tmp_path):
    config_file = tmp_path / "config.yaml"
    config_file.write_text(
        """
browser:
  session_recovery_max_attempts: -1
auth:
  strategy: "manual"
""".strip()
    )

    with pytest.raises(ValidationError):
        load_config(config_file)


def test_load_config_rejects_negative_session_recovery_cooldown_seconds(tmp_path):
    config_file = tmp_path / "config.yaml"
    config_file.write_text(
        """
browser:
  session_recovery_cooldown_seconds: -1
auth:
  strategy: "manual"
""".strip()
    )

    with pytest.raises(ValidationError):
        load_config(config_file)

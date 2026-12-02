import random
import re


def sleep_time_bounds(value: str) -> tuple[int, int]:
    start, separator, end = value.partition("-")
    minimum = int(start)
    maximum = int(end) if separator else minimum
    if minimum < 0 or maximum < minimum:
        raise ValueError("Expected a nonnegative delay or an ascending delay range")
    return minimum, maximum


def parse_sleep_time(value: str) -> int:
    minimum, maximum = sleep_time_bounds(value)
    return minimum if minimum == maximum else random.randint(minimum, maximum)


def _normalize_hour_endpoint(value: str) -> str:
    match = re.fullmatch(r"(\d{1,2})(?:\.(0|5)|:(\d{2}))?", value.strip())
    if not match:
        raise ValueError
    hour, decimal, minutes = match.groups()
    minute = 30 if decimal == "5" else int(minutes or 0)
    if int(hour) > 23 or minute > 59:
        raise ValueError
    return f"{int(hour):02d}:{minute:02d}"


def normalize_hour_value(value: str) -> str:
    text = str(value).strip()
    if "-" not in text:
        raise ValueError(
            "Invalid hour format. Use HH:MM-HH:MM, H-H, H.5-H, or mixed variants like 9:30-10."
        )

    start_text, end_text = text.split("-", maxsplit=1)
    try:
        start = _normalize_hour_endpoint(start_text)
        end = _normalize_hour_endpoint(end_text)
    except ValueError as exc:
        raise ValueError(
            "Invalid hour format. Use HH:MM-HH:MM, H-H, H.5-H, or mixed variants like 9:30-10."
        ) from exc

    if start >= end:
        raise ValueError("Hour range start must be earlier than its end")
    return f"{start}-{end}"

"""Google One Pro / Antigravity quota limits for the desktop status bar.

Mounted at ``/api/plugins/antigravity-quota/`` (declared as ``api`` in
``dashboard/manifest.json``). The desktop half reaches the single endpoint
through ``ctx.rest('/limits')``.

The data comes from the ``antigravity-subscription-directsdk`` provider plugin:
its ``usage.fetch_subscription_usage()`` runs ``agy -p '/usage' --output-format
json`` under an isolated HOME (zero inference, no tokens spent) and returns the
quota groups (Gemini Models, any separate Gemini pool such as Gemini 4 Argon,
and Claude and GPT models) with 5-hour and weekly remaining fractions and reset
timestamps. That is the same source the provider's ``fetch_account_usage`` hook
uses for ``/usage`` in chat, so the chip and ``/usage`` agree. Google OAuth
credentials stay inside ``agy`` and never reach the renderer.

If the provider's internal ``usage`` module is not importable, we fall back to
the public ``profile.fetch_account_usage()`` hook.

Every fresh fetch spawns one short-lived ``agy`` process (~5 s), so the 60 s
cache, single-flight lock, and 30 s failure backoff keep concurrent requests or
refetch bursts from becoming a process storm.
"""

from __future__ import annotations

import importlib
import re
import threading
import time
from datetime import datetime, timezone
from typing import Any, Optional

from fastapi import APIRouter

router = APIRouter()

PROVIDER = "antigravity-subscription-directsdk"

#: Quota moves slowly per turn; one probe a minute keeps concurrent surfaces
#: sharing a single ``agy`` spawn.
CACHE_TTL_S = 60.0

#: After a failed probe, wait this long before spawning another ``agy`` process.
BACKOFF_S = 30.0

#: Live ``agy -p '/usage'`` takes ~5 s on Windows; give cold starts headroom.
PROBE_TIMEOUT_S = 15.0

#: Primary and secondary pool names reported by ``agy``. Any additional pool
#: (e.g. ``Gemini 4 Argon`` on Pro plans) keeps its own distinct name.
CANONICAL_GROUP_SHORT = {
    "gemini models": "Gemini",
    "gemini model": "Gemini",
    "claude and gpt models": "Claude / GPT",
    "claude and gpt model": "Claude / GPT",
}

PRIMARY_GROUP_NAMES = frozenset({"gemini models", "gemini model"})

WINDOW_LABELS = {
    "5h": "Session (5h)",
    "weekly": "Week",
}

WINDOW_ORDER = {"5h": 0, "weekly": 1}

_MODELS_PREFIX_RE = re.compile(r"^models\s+within\s+this\s+group\s*:\s*", re.IGNORECASE)
_SLUG_RE = re.compile(r"[^a-z0-9]+")

_cache_lock = threading.Lock()
_cache: dict[str, Any] = {"at": 0.0, "payload": None}

#: Held for the whole probe so concurrent requests wait for one ``agy`` run.
_fetch_lock = threading.Lock()

_backoff_lock = threading.Lock()
_backoff_until = 0.0


def _num(value: Any) -> Optional[float]:
    """A finite float, or None. Rejects bools so arithmetic stays clean."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value) if value == value and abs(value) != float("inf") else None


def _iso(value: Any) -> Optional[str]:
    """Normalise a timestamp to ISO-8601 UTC; drop epoch-zero / pre-2000 sentinels.

    ``agy`` emits ``1970-01-01T00:00:00Z`` for untouched buckets whose window has
    not started yet. Returning ``None`` keeps the UI from printing a bogus 1970
    reset countdown.
    """
    if isinstance(value, datetime):
        parsed = value
    elif isinstance(value, str) and value.strip():
        text = value.strip()
        text = text[:-1] + "+00:00" if text.endswith("Z") else text
        try:
            parsed = datetime.fromisoformat(text)
        except ValueError:
            return None
    else:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    utc = parsed.astimezone(timezone.utc)
    if utc.year < 2000:
        return None
    return utc.isoformat(timespec="seconds")


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _note_backoff(seconds: float) -> None:
    global _backoff_until
    with _backoff_lock:
        _backoff_until = max(_backoff_until, time.monotonic() + seconds)


def _backoff_remaining() -> float:
    with _backoff_lock:
        return max(0.0, _backoff_until - time.monotonic())


def _slug(text: str) -> str:
    cleaned = _SLUG_RE.sub("_", text.lower()).strip("_")
    return cleaned or "group"


def _find_groups_data(node: Any, depth: int = 0) -> Optional[dict]:
    """Recursively locate the dict carrying ``groups`` in an ``agy`` payload."""
    if not isinstance(node, dict) or depth > 15:
        return None
    groups = node.get("groups")
    if isinstance(groups, list) and any(isinstance(g, dict) for g in groups):
        return node
    for value in node.values():
        found = _find_groups_data(value, depth + 1)
        if found is not None:
            return found
    return None


# ---------------------------------------------------------------------------
# Upstream: the antigravity-subscription-directsdk provider plugin.
# ---------------------------------------------------------------------------


def _provider() -> tuple[Any, Any]:
    """(profile, its usage module) — either may be None."""
    try:
        from providers import get_provider_profile

        profile = get_provider_profile(PROVIDER)
    except Exception:
        return None, None
    if profile is None:
        return None, None
    usage_mod = None
    mod_name = type(profile).__module__
    if mod_name:
        try:
            candidate = importlib.import_module(f"{mod_name}.usage")
            if callable(getattr(candidate, "fetch_subscription_usage", None)):
                usage_mod = candidate
        except Exception:
            usage_mod = None
    return profile, usage_mod


def _fetch(force: bool) -> tuple[Optional[dict], Optional[Any], Optional[str], Optional[str], str]:
    """One probe. Returns (raw_body, snapshot_fallback, fetched_iso, error, source)."""
    profile, usage_mod = _provider()
    if profile is None:
        return None, None, None, f"provider plugin '{PROVIDER}' is not loaded", "none"

    if usage_mod is not None:
        try:
            usage = usage_mod.fetch_subscription_usage(
                force_refresh=force, timeout=PROBE_TIMEOUT_S
            )
        except Exception as exc:
            return None, None, None, f"agy usage raised {type(exc).__name__}", "agy_cli"
        if usage is not None and isinstance(getattr(usage, "raw", None), dict):
            return usage.raw, None, _iso(getattr(usage, "fetched_at", None)), None, "agy_cli"
        return None, None, None, "agy CLI returned no quota data", "agy_cli"

    try:
        snapshot = profile.fetch_account_usage(force_refresh=force)
    except Exception as exc:
        return None, None, None, f"provider hook raised {type(exc).__name__}", "fetch_account_usage"
    if snapshot is None:
        return None, None, None, "provider hook returned nothing", "fetch_account_usage"
    raw = getattr(snapshot, "raw", None)
    fetched = _iso(getattr(snapshot, "fetched_at", None))
    if isinstance(raw, dict):
        return raw, None, fetched, None, str(getattr(snapshot, "source", None) or "agy_cli")
    windows = getattr(snapshot, "windows", ()) or ()
    if windows:
        return None, snapshot, fetched, None, "fetch_account_usage"
    reason = getattr(snapshot, "unavailable_reason", None)
    return None, None, fetched, reason or "provider hook returned no windows", "fetch_account_usage"


# ---------------------------------------------------------------------------
# Normalisation: agy JSON (or AccountUsageSnapshot fallback) -> chip payload.
# ---------------------------------------------------------------------------


def _normalize_window(raw_window: Any) -> str:
    text = str(raw_window or "").strip().lower()
    if text in ("5h", "five_hour", "5-hour") or "5h" in text:
        return "5h"
    if text in ("weekly", "week", "7d") or "week" in text:
        return "weekly"
    return str(raw_window or "unknown").strip() or "unknown"


def _bucket_sort_key(bucket: dict) -> tuple[int, str]:
    return (WINDOW_ORDER.get(bucket["window"], 99), bucket["label"])


def _group_sort_key(indexed: tuple[int, dict]) -> tuple[int, int]:
    idx, group = indexed
    rank = 0 if group["is_primary"] else (1 if group["is_gemini"] else 2)
    return (rank, idx)


def _groups_from_raw(body: dict) -> list[dict]:
    data = _find_groups_data(body)
    if not isinstance(data, dict):
        return []
    raw_groups = data.get("groups")
    if not isinstance(raw_groups, list):
        return []

    groups: list[dict] = []
    for raw_group in raw_groups:
        if not isinstance(raw_group, dict):
            continue
        name = " ".join(str(raw_group.get("name") or "Unknown").split()) or "Unknown"
        lower = name.lower()
        is_primary = lower in PRIMARY_GROUP_NAMES
        is_gemini = is_primary or "gemini" in lower
        short_name = CANONICAL_GROUP_SHORT.get(lower, name)

        desc_raw = raw_group.get("description")
        desc = str(desc_raw).strip() if isinstance(desc_raw, str) and desc_raw.strip() else None
        models: Optional[str] = None
        if desc and _MODELS_PREFIX_RE.match(desc):
            models = _MODELS_PREFIX_RE.sub("", desc).strip() or None
            desc = None

        raw_buckets = raw_group.get("buckets")
        buckets: list[dict] = []
        if isinstance(raw_buckets, list):
            for raw_bucket in raw_buckets:
                if not isinstance(raw_bucket, dict):
                    continue
                frac = _num(raw_bucket.get("remaining_fraction"))
                if frac is None:
                    continue
                frac = max(0.0, min(1.0, frac))
                rem_pct = round(frac * 100.0, 6)
                used_pct = round(max(0.0, min(100.0, (1.0 - frac) * 100.0)), 6)
                win = _normalize_window(raw_bucket.get("window"))
                b_name = raw_bucket.get("name")
                fallback_label = str(b_name).strip() if isinstance(b_name, str) and b_name.strip() else win
                label = WINDOW_LABELS.get(win, fallback_label)
                resets_at = _iso(raw_bucket.get("reset_time"))
                b_id = str(raw_bucket.get("id") or f"{_slug(name)}_{win}").strip()
                buckets.append({
                    "id": b_id,
                    "window": win,
                    "label": label,
                    "used_pct": used_pct,
                    "remaining_pct": rem_pct,
                    "resets_at": resets_at,
                    "untouched": used_pct == 0.0 and resets_at is None,
                })

        buckets.sort(key=_bucket_sort_key)
        if not buckets:
            continue
        groups.append({
            "id": "gemini" if is_primary else ("claude_gpt" if lower.startswith("claude and gpt") else _slug(name)),
            "name": name,
            "short_name": short_name,
            "models": models,
            "description": desc,
            "is_primary": is_primary,
            "is_gemini": is_gemini,
            "buckets": buckets,
        })

    return [g for _, g in sorted(enumerate(groups), key=_group_sort_key)]


def _groups_from_snapshot(snapshot: Any) -> list[dict]:
    """Public-hook fallback when ``AccountUsageSnapshot.raw`` is absent."""
    grouped: dict[str, list[dict]] = {}
    for window in getattr(snapshot, "windows", ()) or ():
        raw_label = str(getattr(window, "label", "") or "").strip()
        match = re.match(r"^(.*?)\s*\(([^)]+)\)$", raw_label)
        group_name = match.group(1).strip() if match else (raw_label or "Gemini")
        win = _normalize_window(match.group(2) if match else raw_label)
        used = _num(getattr(window, "used_percent", None))
        if used is None:
            continue
        used_pct = round(max(0.0, min(100.0, used)), 6)
        rem_pct = round(max(0.0, min(100.0, 100.0 - used_pct)), 6)
        resets_at = _iso(getattr(window, "reset_at", None))
        grouped.setdefault(group_name, []).append({
            "id": f"{_slug(group_name)}_{win}",
            "window": win,
            "label": WINDOW_LABELS.get(win, win),
            "used_pct": used_pct,
            "remaining_pct": rem_pct,
            "resets_at": resets_at,
            "untouched": used_pct == 0.0 and resets_at is None,
        })

    groups: list[dict] = []
    for name, buckets in grouped.items():
        buckets.sort(key=_bucket_sort_key)
        lower = name.lower()
        is_primary = lower in ("gemini", "gemini models", "gemini model")
        is_gemini = is_primary or "gemini" in lower
        groups.append({
            "id": "gemini" if is_primary else _slug(name),
            "name": "Gemini Models" if lower == "gemini" else name,
            "short_name": "Gemini" if is_primary else name,
            "models": None,
            "description": None,
            "is_primary": is_primary,
            "is_gemini": is_gemini,
            "buckets": buckets,
        })
    return [g for _, g in sorted(enumerate(groups), key=_group_sort_key)]


def _pick_bucket(groups: list[dict], window: str) -> Optional[dict]:
    """Pick the headline bucket for ``window`` (primary Gemini first, else any)."""
    for group in groups:
        if group["is_primary"]:
            for bucket in group["buckets"]:
                if bucket["window"] == window:
                    return bucket
    for group in groups:
        for bucket in group["buckets"]:
            if bucket["window"] == window:
                return bucket
    return None


def _normalize(raw: Optional[dict], snapshot: Optional[Any], fetched_iso: Optional[str], source: str) -> dict:
    groups = _groups_from_raw(raw) if raw is not None else _groups_from_snapshot(snapshot)
    session = _pick_bucket(groups, "5h")
    week = _pick_bucket(groups, "weekly")
    all_used = [b["used_pct"] for g in groups for b in g["buckets"] if b["used_pct"] is not None]
    gemini_used = [
        b["used_pct"] for g in groups if g["is_gemini"] for b in g["buckets"] if b["used_pct"] is not None
    ]
    available = bool(groups)
    return {
        "available": available,
        "source": source,
        "groups": groups,
        "session": session,
        "week": week,
        "gemini_max_used_pct": max(gemini_used) if gemini_used else (max(all_used) if all_used else None),
        "max_used_pct": max(all_used) if all_used else None,
        "fetched_at": fetched_iso or _now_iso(),
        "error": None if available else "no quota groups in the agy response",
    }


def _limits_payload(force: bool) -> dict:
    """Current Antigravity quota pools; last good snapshot (``stale: true``) on failure."""
    with _cache_lock:
        cached = _cache["payload"]
        fresh = cached is not None and (time.monotonic() - _cache["at"]) < CACHE_TTL_S
    if fresh and not force:
        return cached | {"stale": False, "cached": True}

    with _fetch_lock:
        # Another caller may have refreshed the cache while we waited.
        with _cache_lock:
            cached = _cache["payload"]
            fresh = cached is not None and (time.monotonic() - _cache["at"]) < CACHE_TTL_S
        if fresh and not force:
            return cached | {"stale": False, "cached": True}

        cooling = _backoff_remaining()
        if cooling > 0 and not force:
            error = f"last probe failed — retrying in {int(cooling) + 1}s"
        else:
            raw, snapshot, fetched_iso, error, source = _fetch(force=force)
            if raw is not None or snapshot is not None:
                payload = _normalize(raw, snapshot, fetched_iso, source)
                if payload["available"]:
                    with _cache_lock:
                        _cache.update({"at": time.monotonic(), "payload": payload})
                    return payload | {"stale": False, "cached": False}
                error = payload["error"]
            _note_backoff(BACKOFF_S)

    if cached is not None:
        return cached | {"stale": True, "cached": True, "error": error}
    return {
        "available": False,
        "stale": False,
        "cached": False,
        "error": error or "no Antigravity quota data",
        "fetched_at": _now_iso(),
    }


@router.get("/limits")
def get_limits(force: bool = False) -> dict:
    """Google One Pro / Antigravity quota pools (Gemini 5h + weekly, plus any secondary pools)."""
    return _limits_payload(force)

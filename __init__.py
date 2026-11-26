"""Antigravity Quota — Hermes agent half.

The feature is the desktop status-bar chip plus its dashboard API
(``dashboard/plugin_api.py``, mounted at ``/api/plugins/antigravity-quota/``).
Nothing needs registering in the agent process, so ``register`` is a deliberate
no-op: a ``plugin.yaml`` with nothing loadable beside it fails
``hermes plugins validate``.

The limits come from the ``antigravity-subscription-directsdk`` provider plugin,
which also serves ``/usage`` in chat — this package only renders them.
"""

from __future__ import annotations

from typing import Any


def register(ctx: Any) -> None:  # noqa: ARG001 - the plugin API's fixed signature
    """No agent-side registrations: the chip is desktop-side, the fetch is the provider's."""
    return None

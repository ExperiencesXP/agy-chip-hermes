# Antigravity Quota

Google One Pro / Antigravity **quota pools** in the Hermes desktop status bar — the same pools
`agy`'s `/usage` and `/usage` in chat report.

```
[rocket] 5h 17% · wk 5%      # used, Gemini Models 5-hour · weekly
[rocket] 17%                 # compact: the tighter of the two (switch in the popover header)
```

One of three sibling chips — [`nw-chip-hermes`](https://github.com/ExperiencesXP/nw-chip-hermes),
[`claude-chip-hermes`](https://github.com/ExperiencesXP/claude-chip-hermes),
[`agy-chip-hermes`](https://github.com/ExperiencesXP/agy-chip-hermes) — that share one chip and
popover kit (see *Shared design* below).

The popover gives every pool Antigravity reports its own section (`Gemini Models`, any separate
Gemini pool such as `Gemini 4 Argon`, and `Claude and GPT models`) with a meter per window,
local reset time and countdown; hovering a section heading lists the models it covers. Untouched
pools whose upstream reset is the epoch (`1970-01-01T00:00:00Z`) show `not started` instead of a
bogus 1970 countdown.

## Where the numbers come from

| Path | What it is |
|---|---|
| `plugins/antigravity-subscription-directsdk/` | Provider plugin. `usage.fetch_subscription_usage()` runs `agy -p '/usage' --output-format json` — zero inference, zero tokens — and also backs `/usage` in chat. |
| `plugins/antigravity-quota/` | This package. `dashboard/plugin_api.py` serves `GET /api/plugins/antigravity-quota/limits`; `desktop/plugin.js` renders the chip. |

Google OAuth credentials stay inside `agy`: neither plugin reads or forwards them to the
renderer. If the provider's internal `usage` module is unavailable, the API falls back to
`profile.fetch_account_usage()`.

## Behaviour

- **Refresh**: after each completed turn, plus a poll you pick in the popover
  (`turn` / `1m` / `2m` / `5m`, default 2m — the same menu as the sibling chips). **Now** forces a
  fresh probe (`force=true`, bypassing the 60 s cache).
- **Compact**: a switch in the popover header shrinks the chip to the higher of the Gemini
  session and week percentages; the full reading stays in the tooltip. Persisted per plugin.
- **Cost**: each uncached fetch spawns one short-lived `agy` process (~5 s on Windows). The server
  caches 60 s, runs one probe at a time, backs off 30 s after a failure, and serves the last good
  snapshot marked stale instead of blanking the chip.
- **Precision**: percentages are **used** (`(1 − remaining_fraction) × 100`). Upstream reports
  floats: one decimal, a trailing `.0` dropped, two decimals near the ends, `<0.01%` / `>99.99%`
  beyond them — non-zero usage never prints `0%`, a not-quite-full pool never prints `100%`.
- **Tone**: tracks the Gemini pools — amber from 75% used, red from 90%.

## Shared design

All three chips render through the same **quota-chip kit** block, duplicated verbatim in each
`desktop/plugin.js` (runtime plugins cannot import each other): the trigger, the popover header
(icon · title · *Compact* switch), uppercase section headings, meters (label · `x% used` · bar ·
reset note), key/value rows, amber/red notes, and the footer (`updated …` · refresh menu · **Now**).
`node scripts/kit-hash.mjs` prints the block's hash — it must match across the three repos, so
change the kit in all three at once.

## Install

1. Clone into `$HERMES_HOME/plugins/antigravity-quota`, then `hermes plugins enable antigravity-quota`.
   Needs the `antigravity-subscription-directsdk` provider plugin.
2. Restart the backend (or the app) so `/api/plugins/antigravity-quota/limits` mounts.
3. Capabilities → Plugins → Antigravity Quota → switch on the **Desktop** half (packaged desktop
   halves ship off), then ⌘K → Reload desktop plugins.

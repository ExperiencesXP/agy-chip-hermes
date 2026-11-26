/**
 * Antigravity Quota — Google One Pro / Gemini limits in the status bar.
 *
 * Part of the `antigravity-quota` agent package; the Electron shell copies this
 * half into `<hermes home>/desktop-plugins/antigravity-quota/` and the renderer
 * loads it from there. Plain ESM, uncompiled — UI is jsx() calls, and only
 * `@hermes/plugin-sdk`, `react` and `react/jsx-runtime` resolve.
 *
 * The numbers are the subscription's quota pools (Gemini Models 5h + weekly,
 * any separate Gemini pool such as Gemini 4 Argon, and Claude/GPT models),
 * fetched server-side by dashboard/plugin_api.py ->
 * GET /api/plugins/antigravity-quota/limits, which asks the `agy` CLI itself
 * (`/usage`, zero inference). Google credentials never reach the renderer.
 *
 * Percentages are USED (`(1 - remaining_fraction) * 100`).
 */

import {
  atom,
  Button,
  cn,
  Codicon,
  haptic,
  host,
  Popover,
  PopoverContent,
  PopoverTrigger,
  queryClient,
  SegmentedControl,
  STATUSBAR_AREAS,
  Switch,
  usePluginI18n,
  useQuery,
  useValue
} from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'

/* ── quota-chip kit v2 ─────────────────────────────────────────────────────
 * Shared verbatim by neuralwatt-quota, claude-quota and antigravity-quota so
 * the three status-bar chips and their popovers read as one family. Runtime
 * plugins cannot import each other, so this block is duplicated: change it in
 * all three files at once (check.mjs in each repo hashes it).
 *
 * Every class here exists in the app's compiled CSS — a runtime plugin is not
 * scanned by Tailwind, so an unknown class silently does nothing.
 * ────────────────────────────────────────────────────────────────────────── */

/** Used-% thresholds: amber, then red. Percentages are USED everywhere. */
const WARN_PCT = 75
const DANGER_PCT = 90

/** One refresh menu for all three chips: turn-only, 1m, 2m, 5m. Two of the
 *  three spawn a CLI per uncached fetch behind a 60 s cache, so nothing faster. */
const POLL_CHOICES = ['0', '60', '120', '300']

/** A stored interval from an older menu (e.g. 30 s) falls back to the default. */
function storedPoll(storage, key, fallback) {
  const seconds = Number(storage.get(key, fallback))

  return POLL_CHOICES.includes(String(seconds)) ? seconds : fallback
}

/** The popover box owns the width; panels inside are `w-full` and never set one. */
const POPOVER_BOX = 'w-80 max-w-[calc(100vw-1rem)]'

const TEXT_TONE = {
  danger: 'text-destructive hover:text-destructive',
  warn: 'text-amber-600 hover:text-amber-600',
  normal: 'text-(--ui-text-tertiary)'
}

/** Bars fill with `bg-current` under a text colour (`bg-amber-600` is not built). */
const BAR_TONE = { danger: 'text-destructive', warn: 'text-amber-600', normal: 'text-(--ui-accent)' }

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function clampPct(value) {
  const n = num(value)

  return n === null ? null : Math.min(100, Math.max(0, n))
}

/** One percentage format for all three chips. Whole numbers stay whole (Claude
 *  reports integers, so no decimals are invented); fractional values get one
 *  decimal, widening near the ends so non-zero usage never prints as 0% and a
 *  not-quite-full pool never prints as 100%. */
function pctText(value) {
  const v = clampPct(value)

  if (v === null) {
    return '—'
  }

  if (Number.isInteger(v)) {
    return `${v}%`
  }

  if (v < 0.01) {
    return '<0.01%'
  }

  if (v > 99.99) {
    return '>99.99%'
  }

  // Number() drops a trailing ".0", so 16.98 reads "17%" beside Claude's "31%".
  return `${Number(v.toFixed(v < 0.1 || v > 99.9 ? 2 : 1))}%`
}

function toneForUsed(used) {
  const n = num(used)

  if (n !== null && n >= DANGER_PCT) {
    return 'danger'
  }

  if (n !== null && n >= WARN_PCT) {
    return 'warn'
  }

  return 'normal'
}

function worst(...tones) {
  return tones.includes('danger') ? 'danger' : tones.includes('warn') ? 'warn' : 'normal'
}

function relativeAge(iso) {
  const then = iso ? Date.parse(iso) : NaN

  if (Number.isNaN(then)) {
    return null
  }

  const seconds = Math.max(0, Math.round((Date.now() - then) / 1000))

  if (seconds < 90) {
    return `${seconds}s ago`
  }

  const minutes = Math.round(seconds / 60)

  return minutes < 90 ? `${minutes}m ago` : `${Math.round(minutes / 60)}h ago`
}

/** Instants before 2000 are "no reset" sentinels (agy reports the epoch). */
function realInstant(iso) {
  const then = iso ? new Date(iso) : null

  return then && !Number.isNaN(then.getTime()) && then.getUTCFullYear() >= 2000 ? then : null
}

/** "27m" / "3h 27m" / "6d 12h" until an instant. */
function countdown(iso) {
  const then = realInstant(iso)

  if (!then) {
    return null
  }

  const minutes = Math.max(0, Math.round((then.getTime() - Date.now()) / 60000))

  if (minutes < 60) {
    return `${minutes}m`
  }

  const hours = Math.floor(minutes / 60)

  return hours < 24 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`
}

/** Local wall-clock of a reset: time only today, weekday + date further out. */
function resetClock(iso) {
  const then = realInstant(iso)

  if (!then) {
    return null
  }

  const time = then.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })

  return then.toDateString() === new Date().toDateString()
    ? time
    : `${then.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })} ${time}`
}

/** "resets Thu 3 Dec 12:46 · in 6d 23h", or null without a real instant. */
function resetText(t, iso) {
  const clock = resetClock(iso)

  return clock ? t('resets', clock, countdown(iso)) : null
}

/** The status-bar trigger. A plain element (not a component) so Radix's
 *  `asChild` slot can merge its handlers and ref straight onto the button. */
function chipButton({ compact, compactText, fullText, icon, stale, title, tone }) {
  return jsx('button', {
    'aria-label': `${title}: ${fullText}`,
    className: cn(
      'inline-flex h-full shrink-0 items-center gap-1 whitespace-nowrap px-1.5 font-mono text-[0.6875rem] tabular-nums transition-colors',
      'hover:bg-(--chrome-action-hover) hover:text-foreground',
      TEXT_TONE[tone],
      stale ? 'opacity-70' : undefined
    ),
    title: compact ? `${title} — ${fullText}` : title,
    type: 'button',
    onMouseDown: () => haptic('tap'),
    children: [jsx(Codicon, { name: icon, size: '0.95em' }, 'icon'), jsx('span', { children: compact ? compactText : fullText }, 'text')]
  })
}

function PanelHeader({ compact, icon, onCompact, t, title }) {
  return jsxs('div', {
    className: 'mb-1 flex min-w-0 items-center justify-between gap-2',
    children: [
      jsxs('span', {
        className: 'flex min-w-0 items-center gap-1',
        children: [
          jsx(Codicon, { className: 'shrink-0 text-(--ui-accent)', name: icon, size: '0.95em' }, 'icon'),
          jsx('span', { className: 'min-w-0 truncate font-medium', children: title }, 'title')
        ]
      }),
      jsxs('label', {
        className: 'flex shrink-0 cursor-pointer items-center gap-1 text-[0.625rem] text-(--ui-text-quaternary)',
        title: t('compact_hint'),
        children: [
          jsx('span', { children: t('compact') }, 'label'),
          jsx(Switch, { checked: compact, onCheckedChange: onCompact, size: 'xs' }, 'switch')
        ]
      })
    ]
  })
}

/** A titled group. `hint` (e.g. the models a pool covers) shows on hover. */
function Section({ children, first, hint, title }) {
  return jsxs('div', {
    className: cn('min-w-0', first ? 'pt-1' : 'mt-2 border-t border-(--ui-stroke-secondary) pt-2'),
    children: [
      jsx('div', {
        className: 'min-w-0 truncate text-[0.625rem] font-medium uppercase tracking-wider text-(--ui-text-quaternary)',
        title: hint || undefined,
        children: title
      }),
      children
    ]
  })
}

/** Label + "x% used", a bar, and one quiet note line (resets / amounts). */
function Meter({ label, note, t, tone, used }) {
  const pct = clampPct(used)
  const level = tone || toneForUsed(pct)

  return jsxs('div', {
    className: 'min-w-0 py-1',
    children: [
      jsxs('div', {
        className: 'flex min-w-0 items-baseline justify-between gap-4',
        children: [
          jsx('span', { className: 'min-w-0 truncate text-(--ui-text-tertiary)', title: label, children: label }),
          jsx('span', {
            className: cn(
              'shrink-0 whitespace-nowrap font-mono text-[0.6875rem] tabular-nums',
              level === 'normal' ? undefined : TEXT_TONE[level]
            ),
            children: t('used', pctText(pct))
          })
        ]
      }),
      jsx('div', {
        className: 'mt-0.5 h-1 w-full overflow-hidden rounded-full bg-(--ui-stroke-secondary)',
        children: jsx('div', {
          className: cn('h-full rounded-full bg-current', BAR_TONE[level]),
          style: { width: `${pct === null ? 0 : pct}%` }
        })
      }),
      note
        ? jsx('div', { className: 'break-words pt-0.5 text-[0.625rem] text-(--ui-text-quaternary)', children: note })
        : null
    ]
  })
}

/** Label left, value right; the value wraps inside the box instead of pushing out. */
function Row({ label, tone, value }) {
  return jsxs('div', {
    className: 'flex min-w-0 items-baseline justify-between gap-4 py-0.5',
    children: [
      jsx('span', { className: 'shrink-0 text-(--ui-text-tertiary)', children: label }),
      jsx('span', {
        className: cn('min-w-0 break-words text-right font-mono text-[0.6875rem] tabular-nums', tone),
        children: value
      })
    ]
  })
}

function SwitchRow({ checked, hint, label, onChange }) {
  return jsxs('label', {
    className: 'flex min-w-0 cursor-pointer items-center justify-between gap-4 py-0.5',
    title: hint || undefined,
    children: [
      jsx('span', { className: 'min-w-0 truncate text-(--ui-text-tertiary)', children: label }),
      jsx(Switch, { checked, onCheckedChange: onChange, size: 'xs' })
    ]
  })
}

/** A one-line status message: amber for stale data, red for a hard stop. */
function Note({ children, tone }) {
  return jsx('div', {
    className: cn('mt-1 break-words', tone === 'danger' ? 'text-destructive' : 'text-amber-600'),
    children
  })
}

function PanelFooter({ age, choices, onNow, onPoll, poll, refreshing, t }) {
  return jsxs('div', {
    className:
      'mt-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-t border-(--ui-stroke-secondary) pt-2',
    children: [
      jsx('span', {
        className: 'whitespace-nowrap text-(--ui-text-quaternary)',
        children: age ? t('updated', age) : t('loading')
      }),
      jsxs('div', {
        className: 'ml-auto flex items-center gap-1',
        title: t('refresh_hint'),
        children: [
          jsx(SegmentedControl, {
            options: choices.map(id => ({ id, label: t(`poll_${id}`) })),
            value: String(poll),
            onChange: onPoll
          }),
          jsx(Button, { disabled: refreshing, onClick: onNow, size: 'xs', variant: 'ghost', children: t('now') })
        ]
      })
    ]
  })
}

function Panel({ children }) {
  return jsx('div', { className: 'w-full min-w-0 text-[0.6875rem] leading-relaxed', children })
}

/** Strings the kit renders; each plugin spreads these into its own `en` table. */
const KIT_STRINGS = {
  compact: 'Compact',
  compact_hint: 'Show only the headline number in the status bar',
  updated: age => `updated ${age}`,
  loading: 'Loading…',
  unavailable: reason => `Unavailable — ${reason}`,
  used: pct => `${pct} used`,
  resets: (clock, left) => (left ? `resets ${clock} · in ${left}` : `resets ${clock}`),
  stale: reason => (reason ? `Last good snapshot — ${reason}` : 'Showing the last good snapshot'),
  refresh_hint: 'Auto-refresh interval (every turn always refreshes)',
  now: 'Now',
  poll_0: 'turn',
  poll_60: '1m',
  poll_120: '2m',
  poll_300: '5m'
}

/* ── end quota-chip kit v2 ─────────────────────────────────────────────── */

const ID = 'antigravity-quota'
const QUERY_KEY = [ID, 'limits']

const ICON = 'rocket'

const POLL_STORAGE_KEY = 'pollSeconds'
const POLL_DEFAULT = 120

const COMPACT_STORAGE_KEY = 'compact'

const $pollSeconds = atom(POLL_DEFAULT)
const $compact = atom(false)

let requestLimits = null
let storage = null
let forceNext = false

function bucketsOf(group) {
  return group && Array.isArray(group.buckets) ? group.buckets : []
}

function useLimits() {
  const poll = useValue($pollSeconds)

  return useQuery({
    queryKey: QUERY_KEY,
    queryFn: () => {
      const path = forceNext ? '/limits?force=true' : '/limits'
      forceNext = false

      return requestLimits(path)
    },
    refetchInterval: poll > 0 ? poll * 1000 : false,
    refetchOnWindowFocus: true,
    retry: 1,
    staleTime: 10_000
  })
}

function LimitsChip() {
  const t = usePluginI18n(ID)
  const compact = useValue($compact)
  const { data, isPending } = useLimits()
  const limits = data && data.available ? data : null
  const session = limits ? limits.session : null
  const week = limits ? limits.week : null

  const parts = []

  if (session) {
    parts.push(`${t('chip_session')} ${pctText(session.used_pct)}`)
  }

  if (week) {
    parts.push(`${t('chip_week')} ${pctText(week.used_pct)}`)
  }

  const headline = [session, week].map(b => (b ? num(b.used_pct) : null)).filter(v => v !== null)
  const peak = headline.length ? Math.max(...headline) : limits ? (limits.gemini_max_used_pct ?? limits.max_used_pct) : null

  if (limits && !parts.length) {
    parts.push(pctText(peak))
  }

  const fullText = parts.length ? parts.join(' · ') : isPending ? '…' : '—'

  // Tone follows the Gemini pools (the primary pool plus any separate Gemini pool).
  const groups = limits && Array.isArray(limits.groups) ? limits.groups : []
  const gemini = groups.filter(g => g && g.is_gemini)
  const tone = !limits
    ? 'normal'
    : worst(...(gemini.length ? gemini : groups).flatMap(bucketsOf).map(b => toneForUsed(b.used_pct)))

  return jsxs(Popover, {
    children: [
      jsx(PopoverTrigger, {
        asChild: true,
        children: chipButton({
          compact,
          compactText: limits ? pctText(peak) : fullText,
          fullText,
          icon: ICON,
          stale: Boolean(data && data.stale),
          title: t('tooltip'),
          tone
        })
      }),
      jsx(PopoverContent, {
        align: 'end',
        className: POPOVER_BOX,
        side: 'top',
        children: jsx(LimitsPanel, { data, t })
      })
    ]
  })
}

function LimitsPanel({ data, t }) {
  const poll = useValue($pollSeconds)
  const compact = useValue($compact)
  const limits = data && data.available ? data : null
  const refreshing = useQuery({ queryKey: QUERY_KEY }).isFetching
  const groups = limits && Array.isArray(limits.groups) ? limits.groups : []

  const setPoll = id => {
    $pollSeconds.set(Number(id))
    storage.set(POLL_STORAGE_KEY, Number(id))
  }

  const setCompact = on => {
    $compact.set(Boolean(on))
    storage.set(COMPACT_STORAGE_KEY, Boolean(on))
  }

  const refreshNow = () => {
    forceNext = true
    void queryClient.invalidateQueries({ queryKey: QUERY_KEY })
  }

  return jsxs(Panel, {
    children: [
      jsx(PanelHeader, { compact, icon: ICON, onCompact: setCompact, t, title: t('title') }),

      !limits
        ? jsx('div', {
            className: 'break-words py-1 text-(--ui-text-tertiary)',
            children: data && data.error ? t('unavailable', data.error) : t('loading')
          })
        : jsxs('div', {
            className: 'min-w-0',
            children: [
              ...groups.map((group, index) =>
                jsx(
                  Section,
                  {
                    first: index === 0,
                    hint: group.models || group.description,
                    title: group.name,
                    children: bucketsOf(group).map(bucket =>
                      jsx(
                        Meter,
                        {
                          label: bucket.label,
                          note: resetText(t, bucket.resets_at) || (bucket.untouched ? t('unused') : null),
                          t,
                          used: bucket.used_pct
                        },
                        bucket.id || bucket.window || bucket.label
                      )
                    )
                  },
                  group.id || group.name
                )
              ),
              data.stale ? jsx(Note, { children: t('stale', data.error || '') }, 'stale') : null
            ]
          }),

      jsx(PanelFooter, {
        age: limits ? relativeAge(data.fetched_at) : null,
        choices: POLL_CHOICES,
        onNow: refreshNow,
        onPoll: setPoll,
        poll,
        refreshing,
        t
      })
    ]
  })
}

export default {
  id: ID,
  name: 'Antigravity Quota',
  register(ctx) {
    requestLimits = path => ctx.rest(path)
    storage = ctx.storage
    $pollSeconds.set(storedPoll(ctx.storage, POLL_STORAGE_KEY, POLL_DEFAULT))
    $compact.set(Boolean(ctx.storage.get(COMPACT_STORAGE_KEY, false)))

    ctx.i18n.register({
      en: {
        ...KIT_STRINGS,
        title: 'Google One Pro · Antigravity',
        tooltip: 'Google One Pro (Antigravity) — Gemini 5-hour · week (used)',
        chip_session: '5h',
        chip_week: 'wk',
        unused: 'not started'
      }
    })

    ctx.register({
      id: 'chip',
      area: STATUSBAR_AREAS.right,
      order: 97,
      render: () => jsx(LimitsChip, {})
    })

    // The server's 60 s cache keeps turns on other providers from spawning `agy`.
    host.onEvent('message.complete', () => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEY })
    })
  }
}

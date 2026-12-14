/**
 * Usage plugin — module entry point.
 * Plan-limit gauges and 30-day token history for Claude Code, Codex and
 * Google Antigravity, one agent at a time.
 */

import type { PluginAPI, PluginContext } from './types.js';

// ── Response shapes (mirror server.ts output; do not import server code) ─

interface TokenCounts { input: number; output: number; cacheCreate: number; cacheRead: number }
interface LiveLimit { kind: string; label: string; percent: number; severity: string; resetsAt: string | null; model: string | null }
interface LiveData {
  plan: string | null; tier: string | null; planName: string | null; limits: LiveLimit[];
  fetchedAt: number; stale: boolean; error: string | null; retryAt: number | null;
  /** Why there are no limits at all, e.g. a setup-token sign-in. */
  notice?: string | null;
}

interface HistoryData {
  daily: { date: string; tokens: TokenCounts; cost: number }[];
  byModel: { model: string; tokens: TokenCounts; cost: number | null }[];
  byProject: { project: string; tokens: TokenCounts; cost: number | null }[];
  totals: { tokens: TokenCounts; cost: number; sessions: number; messages: number };
  /** Zone the days are dates in; UTC when the server did not know the requested one. */
  timeZone?: string;
  /** False when the agent's models have no known prices (Codex). */
  priced?: boolean;
}

interface CodexLive {
  source: 'app-server' | 'rollout' | null;
  plan: string | null; planName: string | null; limits: LiveLimit[];
  fetchedAt: number | null; notice: string | null; credits: string | null;
}

interface AntigravityStatus {
  installed: boolean; version: string | null; signedIn: boolean | null; tier: string | null;
  limits: LiveLimit[]; text: string | null; notice: string | null; fetchedAt: number;
}

export type AgentId = 'claude' | 'codex' | 'antigravity';

// The usage endpoint rate-limits after a handful of calls and the limit is shared
// with Claude Code's own /usage screen, so poll it rarely. The server caches for
// the same interval and backs off on 429, so the refresh button is safe too.
const LIVE_POLL_MS = 5 * 60_000;
const TICK_MS = 60_000;

// ── Theme (follows the CloudCLI host) ───────────────────────────────────
// The plugin is mounted straight into the host page, so host CSS variables
// and fonts are inherited. Every colour reads the host variable, with a
// fallback for hosts that do not define it. Variables are HSL triplets.

const SANS = "Geist, ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif";
const MONO = "'Geist Mono', ui-monospace, SFMono-Regular, Menlo, monospace";

/** Corner radius derived from the host's --radius. */
function radius(minusPx = 0): string {
  return minusPx ? `calc(var(--radius, 0.625rem) - ${minusPx}px)` : 'var(--radius, 0.625rem)';
}

const FALLBACKS = {
  light: {
    background: '60 14.3% 98.6%', foreground: '60 2.6% 7.6%', card: '0 0% 100%',
    popover: '0 0% 100%', 'popover-foreground': '60 2.6% 7.6%',
    primary: '15.5 58.2% 43.1%', muted: '60 3.2% 93.9%', accent: '48 12.2% 92%', 'muted-foreground': '50 2.9% 40.8%',
    border: '60 1.7% 88.4%', input: '60 1.5% 87.3%', ring: '15.1 55.6% 52.4%', destructive: '4.1 59.1% 44.1%',
  },
  dark: {
    background: '0 0% 8.2%', foreground: '45 11.8% 93.3%', card: '60 1.6% 12.4%',
    popover: '60 1.6% 12.4%', 'popover-foreground': '45 11.8% 93.3%',
    primary: '15.2 64.9% 63.1%', muted: '0 0% 12.9%', accent: '0 1.2% 16.7%', 'muted-foreground': '45 3.6% 56.1%',
    border: '0 1.2% 15.9%', input: '30 1.9% 21.2%', ring: '15.2 64.9% 63.1%', destructive: '9.9 72.5% 67.3%',
  },
} as const;

type HostVar = keyof typeof FALLBACKS.light;

interface ThemeColors { bg: string; surface: string; border: string; track: string; text: string; muted: string; accent: string; hover: string; highlight: string; ring: string; ok: string; warn: string; bad: string; pillBar: string; pillRing: string; shadow: string; popover: string; popoverText: string; popoverShadow: string }

function themeColors(dark: boolean): ThemeColors {
  const fb = FALLBACKS[dark ? 'dark' : 'light'];
  const v = (name: HostVar): string => `hsl(var(--${name}, ${fb[name]}))`;
  const shadowColor = dark ? '0 0% 0%' : '30 6% 15%';
  return {
    bg: v('background'),
    surface: v('card'),
    border: v('border'),
    track: v('input'),
    text: v('foreground'),
    muted: v('muted-foreground'),
    accent: v('primary'),
    hover: v('accent'),
    // A faint wash of the muted text colour: --accent is too close to --card in dark mode to mark a column.
    highlight: `hsl(var(--muted-foreground, ${fb['muted-foreground']}) / 0.16)`,
    ring: v('ring'),
    // The host has no success/warning tokens; these are tuned for >= 4.5:1
    // on --card and --background in each mode.
    ok: dark ? 'hsl(142 42% 58%)' : 'hsl(142 52% 30%)',
    warn: dark ? 'hsl(38 82% 62%)' : 'hsl(32 92% 33%)',
    bad: v('destructive'),
    // The host's PillBar: bg-muted/60, the active pill ring-border/50 and shadow-sm.
    pillBar: `hsl(var(--muted, ${fb.muted}) / 0.6)`,
    pillRing: `hsl(var(--border, ${fb.border}) / 0.5)`,
    shadow: `hsl(var(--shadow-color, ${shadowColor}) / ${dark ? 0.3 : 0.08})`,
    // The host's menus: bg-popover, text-popover-foreground, shadow-lg.
    popover: v('popover'),
    popoverText: v('popover-foreground'),
    popoverShadow: `0 12px 28px -6px hsl(var(--shadow-color, ${shadowColor}) / 0.12), 0 4px 8px -4px hsl(var(--shadow-color, ${shadowColor}) / 0.06)`,
  };
}

function sevColor(c: ThemeColors, severity: string, percent: number): string {
  if (percent >= 90 || (severity !== 'normal' && severity !== 'warning')) return c.bad;
  if (percent >= 70 || severity === 'warning') return c.warn;
  return c.ok;
}

// ── Formatting helpers ──────────────────────────────────────────────────

function fmtTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}K`;
  if (n < 1_000_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return `${(n / 1_000_000_000).toFixed(2)}B`;
}

function fmtCost(n: number | null): string {
  return n === null ? '—' : `$${n.toFixed(2)}`;
}

function totalOf(t: TokenCounts): number {
  return t.input + t.output + t.cacheCreate + t.cacheRead;
}

function resetsIn(iso: string | null, nowMs = Date.now()): string {
  if (!iso) return '';
  const ms = Date.parse(iso) - nowMs;
  if (!Number.isFinite(ms)) return '';
  if (ms <= 0) return 'resetting…';
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  if (h >= 48) return `resets in ${Math.floor(h / 24)}d ${h % 24}h`;
  return h > 0 ? `resets in ${h}h ${m}m` : `resets in ${m}m`;
}

function ago(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  return `${Math.floor(m / 60)}h ${m % 60}m ago`;
}

// ── Time zone ───────────────────────────────────────────────────────────
// Reset times and the history's day boundaries follow a time zone picked in the
// header's ⋯ menu. The default ('') is the browser's own zone; the choice is
// kept per browser in localStorage.

const TZ_STORAGE_KEY = 'claude-usage:time-zone';

export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Zones offered in the picker: UTC first, then every IANA zone the browser knows. */
export function timeZoneChoices(): string[] {
  const all: string[] = (Intl as any).supportedValuesOf?.('timeZone') ?? [];
  return ['UTC', ...all.filter((z) => z !== 'UTC')];
}

/**
 * Absolute reset time in `timeZone`, to the nearest minute: "HH:MM" when it is
 * today there, otherwise "YYYY-MM-DD HH:MM"; '' when unknown.
 */
export function formatResetAt(iso: string | null, timeZone: string, nowMs = Date.now()): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    const partsAt = (t: number) => Object.fromEntries(fmt.formatToParts(t).map((x) => [x.type, x.value]));
    const p = partsAt(Math.round(ms / 60_000) * 60_000);
    const now = partsAt(nowMs);
    const time = `${p.hour}:${p.minute}`;
    const today = p.year === now.year && p.month === now.month && p.day === now.day;
    return today ? time : `${p.year}-${p.month}-${p.day} ${time}`;
  } catch {
    return '';
  }
}

/** The zone times are shown in: the picked one, or the browser's when none is picked (''). */
export function effectiveTimeZone(picked: string): string {
  return picked || browserTimeZone();
}

/** A zone id as people read it: "America/New York". */
export function zoneLabel(zone: string): string {
  return zone.replace(/_/g, ' ');
}

/** The menu row's second line: "Local time · Europe/Berlin", or the picked zone. */
export function timeZoneSummary(picked: string, browser = browserTimeZone()): string {
  return picked ? zoneLabel(picked) : `Local time · ${zoneLabel(browser)}`;
}

/** The header chip, shown only when times are not in the browser's own zone. */
export function timeZoneChip(picked: string, browser = browserTimeZone()): string | null {
  return picked && picked !== browser ? `Times in ${zoneLabel(picked)}` : null;
}

/** Lower case, underscores as spaces, single spaces: "new york" finds America/New_York. */
function searchText(s: string): string {
  return s.toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
}

/** How well `zone` matches `q` (0 best), or -1 when it does not. */
function zoneRank(zone: string, q: string): number {
  const z = searchText(zone);
  const city = z.slice(z.lastIndexOf('/') + 1);
  if (z === q || city === q) return 0;
  if (city.startsWith(q)) return 1;
  if (z.split(/[/ ]/).some((part) => part.startsWith(q))) return 2;
  return z.includes(q) ? 3 : -1;
}

/**
 * The picker's list for a search: '' (the browser's zone) first, then the
 * zones that match, best match first (the city, then any word, then any part
 * of the name), in list order within each. An empty search lists them all.
 */
export function filterTimeZones(query: string, choices: readonly string[], browser = browserTimeZone()): string[] {
  const q = searchText(query);
  if (!q) return ['', ...choices];
  const namesLocal = ['local', 'time', 'browser'].some((w) => w.startsWith(q)) || zoneRank(browser, q) >= 0;
  const local = namesLocal ? [''] : [];
  const ranked = choices
    .map((zone, i) => ({ zone, i, rank: zoneRank(zone, q) }))
    .filter((m) => m.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.i - b.i);
  return [...local, ...ranked.map((m) => m.zone)];
}

/**
 * The highlighted row after a key in a list of `count` rows, or null when the
 * key does not move it. Stops at either end, as the host's command lists do.
 */
export function nextActive(key: string, active: number, count: number): number | null {
  if (count === 0) return null;
  const page = 8;
  switch (key) {
    case 'ArrowDown': return active < 0 ? 0 : Math.min(count - 1, active + 1);
    case 'ArrowUp': return active < 0 ? count - 1 : Math.max(0, active - 1);
    case 'PageDown': return Math.min(count - 1, Math.max(active, 0) + page);
    case 'PageUp': return Math.max(0, active - page);
    case 'Home': return 0;
    case 'End': return count - 1;
    default: return null;
  }
}

/** "UTC+9", "UTC-3:30", "UTC" for the zone's offset now; '' when unknown. */
export function zoneOffset(zone: string, nowMs = Date.now()): string {
  try {
    const name = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'shortOffset' })
      .formatToParts(nowMs).find((p) => p.type === 'timeZoneName')?.value ?? '';
    return name === 'GMT' || name === 'GMT+0' ? 'UTC' : name.replace(/^GMT/, 'UTC');
  } catch {
    return '';
  }
}

/** Note for the history card when the server used another zone than the one asked for; null when it used that one. */
export function historyZoneNote(asked: string, used: string | undefined): string | null {
  const actual = used ?? 'UTC';
  return actual === asked ? null : `Days are ${actual} dates: the server does not know ${asked}.`;
}

/**
 * Loads the 30-day history (Claude's, or another agent's `endpoint`) with its days in `timeZone`. The note is judged
 * against the zone this request asked for, not the one picked when the tab
 * renders: while the answer for a newly picked zone is on its way, the tab
 * still shows the previous answer, which was right for its own zone.
 */
export async function fetchHistory(
  rpc: PluginAPI['rpc'],
  timeZone: string,
  endpoint = 'history',
): Promise<{ history: HistoryData; note: string | null }> {
  const history = (await rpc('GET', `${endpoint}?days=30&tz=${encodeURIComponent(timeZone)}`)) as HistoryData;
  return { history, note: historyZoneNote(timeZone, history.timeZone) };
}

type ZoneStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** The browser's localStorage; reading it can throw when storage is blocked. */
function browserStorage(): ZoneStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** The picked zone, '' (the browser's) when none is kept or it is not a zone this browser knows. */
export function loadTimeZone(storage: ZoneStorage | null = browserStorage()): string {
  try {
    const tz = storage?.getItem(TZ_STORAGE_KEY) ?? '';
    return tz && isTimeZone(tz) ? tz : '';
  } catch {
    return '';
  }
}

/** Keeps the picked zone; '' forgets it, so the browser's zone is followed again. */
export function saveTimeZone(tz: string, storage: ZoneStorage | null = browserStorage()): void {
  try {
    if (tz) storage?.setItem(TZ_STORAGE_KEY, tz);
    else storage?.removeItem(TZ_STORAGE_KEY);
  } catch {
    // Storage blocked: the choice lasts until the tab is closed.
  }
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch] as string));
}


// ── Agents ──────────────────────────────────────────────────────────────

// Agent marks as the host draws them (src/shared/ui/*Logo.tsx), so a pill
// here looks like the agent's logo everywhere else in CloudCLI.
const CLAUDE_LOGO = '<svg viewBox="0 0 512 509.64" width="14" height="14" aria-hidden="true" xmlns="http://www.w3.org/2000/svg"><path fill="#D77655" d="M115.612 0h280.775C459.974 0 512 52.026 512 115.612v278.415c0 63.587-52.026 115.612-115.613 115.612H115.612C52.026 509.639 0 457.614 0 394.027V115.612C0 52.026 52.026 0 115.612 0z"/><path fill="#FAF9F5" d="M142.27 316.619l73.655-41.326 1.238-3.589-1.238-1.996-3.589-.001-12.31-.759-42.084-1.138-36.498-1.516-35.361-1.896-8.897-1.895-8.34-10.995.859-5.484 7.482-5.03 10.717.935 23.683 1.617 35.537 2.452 25.782 1.517 38.193 3.968h6.064l.86-2.451-2.073-1.517-1.618-1.517-36.776-24.922-39.81-26.338-20.852-15.166-11.273-7.683-5.687-7.204-2.451-15.721 10.237-11.273 13.75.935 3.513.936 13.928 10.716 29.749 23.027 38.848 28.612 5.687 4.727 2.275-1.617.278-1.138-2.553-4.271-21.13-38.193-22.546-38.848-10.035-16.101-2.654-9.655c-.935-3.968-1.617-7.304-1.617-11.374l11.652-15.823 6.445-2.073 15.545 2.073 6.547 5.687 9.655 22.092 15.646 34.78 24.265 47.291 7.103 14.028 3.791 12.992 1.416 3.968 2.449-.001v-2.275l1.997-26.641 3.69-32.707 3.589-42.084 1.239-11.854 5.863-14.206 11.652-7.683 9.099 4.348 7.482 10.716-1.036 6.926-4.449 28.915-8.72 45.294-5.687 30.331h3.313l3.792-3.791 15.342-20.372 25.782-32.227 11.374-12.789 13.27-14.129 8.517-6.724 16.1-.001 11.854 17.617-5.307 18.199-16.581 21.029-13.75 17.819-19.716 26.54-12.309 21.231 1.138 1.694 2.932-.278 44.536-9.479 24.062-4.347 28.714-4.928 12.992 6.066 1.416 6.167-5.106 12.613-30.71 7.583-36.018 7.204-53.636 12.689-.657.48.758.935 24.164 2.275 10.337.556h25.301l47.114 3.514 12.309 8.139 7.381 9.959-1.238 7.583-18.957 9.655-25.579-6.066-59.702-14.205-20.474-5.106-2.83-.001v1.694l17.061 16.682 31.266 28.233 39.152 36.397 1.997 8.999-5.03 7.102-5.307-.758-34.401-25.883-13.27-11.651-30.053-25.302-1.996-.001v2.654l6.926 10.136 36.574 54.975 1.895 16.859-2.653 5.485-9.479 3.311-10.414-1.895-21.408-30.054-22.092-33.844-17.819-30.331-2.173 1.238-10.515 113.261-4.929 5.788-11.374 4.348-9.478-7.204-5.03-11.652 5.03-23.027 6.066-30.052 4.928-23.886 4.449-29.674 2.654-9.858-.177-.657-2.173.278-22.37 30.71-34.021 45.977-26.919 28.815-6.445 2.553-11.173-5.789 1.037-10.337 6.243-9.2 37.257-47.392 22.47-29.371 14.508-16.961-.101-2.451h-.859l-98.954 64.251-17.618 2.275-7.583-7.103.936-11.652 3.589-3.791 29.749-20.474-.101.102.024.101z"/></svg>';
const CODEX_LOGO = '<svg viewBox="100 100 520 520" width="14" height="14" aria-hidden="true" xmlns="http://www.w3.org/2000/svg"><path fill="currentColor" d="M304.246 294.611V249.028C304.246 245.189 305.687 242.309 309.044 240.392L400.692 187.612C413.167 180.415 428.042 177.058 443.394 177.058C500.971 177.058 537.44 221.682 537.44 269.182C537.44 272.54 537.44 276.379 536.959 280.218L441.954 224.558C436.197 221.201 430.437 221.201 424.68 224.558L304.246 294.611ZM518.245 472.145V363.224C518.245 356.505 515.364 351.707 509.608 348.349L389.174 278.296L428.519 255.743C431.877 253.826 434.757 253.826 438.115 255.743L529.762 308.523C556.154 323.879 573.905 356.505 573.905 388.171C573.905 424.636 552.315 458.225 518.245 472.141V472.145ZM275.937 376.182L236.592 353.152C233.235 351.235 231.794 348.354 231.794 344.515V238.956C231.794 187.617 271.139 148.749 324.4 148.749C344.555 148.749 363.264 155.468 379.102 167.463L284.578 222.164C278.822 225.521 275.942 230.319 275.942 237.039V376.186L275.937 376.182ZM360.626 425.122L304.246 393.455V326.283L360.626 294.616L417.002 326.283V393.455L360.626 425.122ZM396.852 570.989C376.698 570.989 357.989 564.27 342.151 552.276L436.674 497.574C442.431 494.217 445.311 489.419 445.311 482.699V343.552L485.138 366.582C488.495 368.499 489.936 371.379 489.936 375.219V480.778C489.936 532.117 450.109 570.985 396.852 570.985V570.989ZM283.134 463.99L191.486 411.211C165.094 395.854 147.343 363.229 147.343 331.562C147.343 294.616 169.415 261.509 203.48 247.593V356.991C203.48 363.71 206.361 368.508 212.117 371.866L332.074 441.437L292.729 463.99C289.372 465.907 286.491 465.907 283.134 463.99ZM277.859 542.68C223.639 542.68 183.813 501.895 183.813 451.514C183.813 447.675 184.294 443.836 184.771 439.997L279.295 494.698C285.051 498.056 290.812 498.056 296.568 494.698L417.002 425.127V470.71C417.002 474.549 415.562 477.429 412.204 479.346L320.557 532.126C308.081 539.323 293.206 542.68 277.854 542.68H277.859ZM396.852 599.776C454.911 599.776 503.37 558.513 514.41 503.812C568.149 489.896 602.696 439.515 602.696 388.176C602.696 354.587 588.303 321.962 562.392 298.45C564.791 288.373 566.231 278.296 566.231 268.224C566.231 199.611 510.571 148.267 446.274 148.267C433.322 148.267 420.846 150.184 408.37 154.505C386.775 133.392 357.026 119.958 324.4 119.958C266.342 119.958 217.883 161.22 206.843 215.921C153.104 229.837 118.557 280.218 118.557 331.557C118.557 365.146 132.95 397.771 158.861 421.283C156.462 431.36 155.022 441.437 155.022 451.51C155.022 520.123 210.682 571.466 274.978 571.466C287.931 571.466 300.407 569.549 312.883 565.228C334.473 586.341 364.222 599.776 396.852 599.776Z"/></svg>';

/** Antigravity's mark as the host draws it: a theme-coloured tile with a lifted chevron. */
function antigravityLogo(c: ThemeColors): string {
  return `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" xmlns="http://www.w3.org/2000/svg"><rect x="2.5" y="2.5" width="19" height="19" rx="4" style="fill:${c.text}"/><path d="M6.9 13.6 12 8.2l5.1 5.4M9 17.4h6" style="stroke:${c.bg};fill:none" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

export const AGENT_NAMES: Record<AgentId, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };
const AGENT_ORDER: AgentId[] = ['claude', 'codex', 'antigravity'];

function agentLogo(c: ThemeColors, id: AgentId): string {
  if (id === 'codex') return CODEX_LOGO;
  if (id === 'antigravity') return antigravityLogo(c);
  return CLAUDE_LOGO;
}

/**
 * The agents to offer, in a fixed order: those the server found, or Claude
 * alone when it found none (or is an older server without /agents).
 */
export function detectedAgents(answer: unknown): AgentId[] {
  const list = (answer as any)?.agents;
  if (!Array.isArray(list)) return ['claude'];
  const found = new Set(list.filter((a: any) => a?.detected === true).map((a: any) => a.id));
  const ids = AGENT_ORDER.filter((id) => found.has(id));
  return ids.length > 0 ? ids : ['claude'];
}

const AGENT_STORAGE_KEY = 'claude-usage:agent';

function loadAgent(): AgentId | null {
  try {
    const v = localStorage.getItem(AGENT_STORAGE_KEY);
    return v && (AGENT_ORDER as string[]).includes(v) ? (v as AgentId) : null;
  } catch {
    return null;
  }
}

function saveAgent(id: AgentId): void {
  try {
    localStorage.setItem(AGENT_STORAGE_KEY, id);
  } catch {
    // Storage blocked: the choice lasts until the tab is closed.
  }
}

// ── Section renderers ───────────────────────────────────────────────────

function card(c: ThemeColors, title: string, body: string): string {
  return `
    <div style="background:${c.surface};border:1px solid ${c.border};border-radius:${radius()};padding:18px;margin-bottom:12px">
      <div style="display:flex;align-items:center;gap:8px;font-size:0.68rem;font-weight:500;color:${c.muted};letter-spacing:0.08em;text-transform:uppercase;margin-bottom:14px">${title}</div>
      ${body}
    </div>`;
}

function errorNote(c: ThemeColors, msg: string): string {
  return `<div style="font-size:0.8rem;color:${c.warn}">⚠ ${esc(msg)}</div>`;
}

function mutedNote(c: ThemeColors, msg: string, extra = ''): string {
  return `<div style="font-size:0.75rem;line-height:1.1rem;color:${c.muted};${extra}">${esc(msg)}</div>`;
}

/** The small "updated 3m ago" after a card title. */
function cardMeta(c: ThemeColors, text: string): string {
  return `<span style="font-family:${MONO};font-size:0.65rem;font-weight:400;letter-spacing:0;text-transform:none;color:${c.muted};margin-left:8px">${esc(text)}</span>`;
}

/** Badge text: the plan's display name ("Ultra") when known, else the raw codes ("max · max_20x"). */
export function planLabel(
  live: Pick<LiveData, 'plan' | 'tier' | 'planName'> | null,
): { text: string; title: string | null } | null {
  if (!live) return null;
  let codes: string | null = null;
  if (live.plan) {
    codes = live.tier ? `${live.plan} · ${live.tier.replace(/^default_claude_/, '')}` : live.plan;
  }
  if (live.planName) return { text: live.planName, title: codes };
  return codes ? { text: codes, title: null } : null;
}

function badge(c: ThemeColors, label: { text: string; title: string | null } | null): string {
  if (!label) return '';
  const title = label.title ? ` title="${esc(label.title)}"` : '';
  return `<span class="cu-badge"${title} style="flex-shrink:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10px;font-weight:600;line-height:1.4;border:1px solid ${c.border};border-radius:${radius(2)};padding:1px 8px;color:${c.muted}">${esc(label.text)}</span>`;
}

/** Text shown in place of the gauges when there are none. */
export function emptyLimitsText(live: Pick<LiveData, 'notice'> | null): string {
  return live?.notice || 'No limit data available.';
}

/** "42% · resets in 2h 5m · 17:30": the parts that are known, joined. */
export function gaugeMeta(percent: number, resetsAt: string | null, timeZone: string, nowMs = Date.now()): string {
  const parts = [`${percent}%`];
  if (resetsAt) {
    parts.push(resetsIn(resetsAt, nowMs));
    const at = formatResetAt(resetsAt, timeZone, nowMs);
    if (at) parts.push(at);
  }
  return parts.filter(Boolean).join(' · ');
}

function renderGauges(c: ThemeColors, limits: LiveLimit[], timeZone: string): string {
  return limits.map((l) => {
    const color = sevColor(c, l.severity, l.percent);
    const pct = Math.max(0, Math.min(100, l.percent));
    return `
      <div class="cu-gauge">
        <div style="display:flex;flex-wrap:wrap;justify-content:space-between;column-gap:8px;row-gap:2px;font-size:0.8rem;margin-bottom:6px">
          <span>${esc(l.label)}</span>
          <span style="font-family:${MONO};font-size:0.72rem;color:${c.muted}">${esc(gaugeMeta(l.percent, l.resetsAt, timeZone))}</span>
        </div>
        <div style="height:6px;background:${c.track};border-radius:${radius(6)};overflow:hidden">
          <div class="cu-fill" style="height:100%;width:${pct}%;background:${color};border-radius:${radius(6)}"></div>
        </div>
      </div>`;
  }).join('');
}

function renderLive(c: ThemeColors, live: LiveData | null, error: string | null, timeZone: string): string {
  // A notice means nothing was fetched, so there is no "updated" time to show.
  const updated = live && !live.notice ? cardMeta(c, `updated ${ago(Date.now() - live.fetchedAt)}`) : '';
  let body: string;
  if (error) {
    body = errorNote(c, error);
  } else if (!live || live.limits.length === 0) {
    body = mutedNote(c, emptyLimitsText(live));
  } else {
    body = live.stale && live.error
      ? errorNote(c, `${live.error} Showing last reading from ${ago(Date.now() - live.fetchedAt)}.`) + `<div style="height:10px"></div>`
      : '';
    body += renderGauges(c, live.limits, timeZone);
  }
  return card(c, `plan limits ${updated}`, body);
}

/** Line under Codex's gauges: where they come from. */
export function codexSourceNote(live: Pick<CodexLive, 'source' | 'fetchedAt' | 'notice'>, nowMs = Date.now()): string | null {
  if (live.source !== 'rollout') return null;
  const when = live.fetchedAt === null ? '' : ` (${ago(nowMs - live.fetchedAt)})`;
  const why = live.notice ? ` ${live.notice}` : '';
  return `As recorded by your last Codex turn${when}, not read live.${why}`;
}

function renderCodexLive(c: ThemeColors, live: CodexLive | null, error: string | null, timeZone: string): string {
  let meta = '';
  if (live?.fetchedAt != null) {
    meta = cardMeta(c, `${live.source === 'rollout' ? 'recorded' : 'updated'} ${ago(Date.now() - live.fetchedAt)}`);
  }
  let body: string;
  if (error) body = errorNote(c, error);
  else if (!live) body = mutedNote(c, 'Loading…');
  else if (live.limits.length === 0) body = mutedNote(c, live.notice || 'No limit data available.');
  else {
    body = renderGauges(c, live.limits, timeZone);
    const note = codexSourceNote(live);
    if (note) body += mutedNote(c, note, 'margin-top:14px');
    else if (live.notice) body += mutedNote(c, live.notice, 'margin-top:14px');
    if (live.credits) body += mutedNote(c, live.credits, `margin-top:6px;font-family:${MONO}`);
  }
  return card(c, `rate limits ${meta}`, body);
}

function renderAntigravity(c: ThemeColors, s: AntigravityStatus | null, error: string | null, timeZone: string): string {
  let body: string;
  if (error) body = errorNote(c, error);
  else if (!s) body = mutedNote(c, 'Asking agy…');
  else if (s.limits.length > 0) body = renderGauges(c, s.limits, timeZone);
  else if (s.text) body = `<pre style="margin:0;white-space:pre-wrap;word-break:break-word;font-family:${MONO};font-size:0.72rem;line-height:1.1rem;color:${c.text}">${esc(s.text)}</pre>`;
  else body = mutedNote(c, s.notice || 'No quota data available.');
  if (s?.version) body += mutedNote(c, `agy ${s.version}`, `margin-top:14px;font-family:${MONO};font-size:0.65rem`);
  const meta = s && s.signedIn ? cardMeta(c, `updated ${ago(Date.now() - s.fetchedAt)}`) : '';
  const quota = card(c, `quota ${meta}`, body);
  const history = card(c, 'usage history (30 days)', mutedNote(c,
    'Not available for Antigravity. agy reports token counts only while a chat is running, '
    + 'and keeps no token history this plugin can read without opening its private conversation files.'));
  return quota + history;
}

/** The line under the chart: the date range, or the active day's figures. */
function chartReadout(c: ThemeColors, daily: HistoryData['daily'], active: number | null, showCost: boolean): string {
  const d = active === null ? undefined : daily[active];
  if (!d) return `<span>${daily[0]?.date ?? ''}</span><span>${daily[daily.length - 1]?.date ?? ''}</span>`;
  const cost = showCost ? ` · <span style="color:${c.accent}">${fmtCost(d.cost)}</span>` : '';
  return `<span style="color:${c.text}">${d.date}</span>
    <span>${fmtTokens(totalOf(d.tokens))} tokens${cost}</span>`;
}

function renderChart(c: ThemeColors, daily: HistoryData['daily'], active: number | null, showCost: boolean): string {
  const max = Math.max(1, ...daily.map((d) => totalOf(d.tokens)));
  const bars = daily.map((d, i) => {
    const h = Math.round((totalOf(d.tokens) / max) * 100);
    const cost = showCost ? ` · ${fmtCost(d.cost)}` : '';
    const label = `${d.date}: ${fmtTokens(totalOf(d.tokens))} tokens${cost}`;
    return `<div class="cu-day" data-day="${i}"${i === active ? ' data-active' : ''} role="img" aria-label="${label}" style="flex:1;display:flex;align-items:flex-end;height:90px;border-radius:${radius(8)} ${radius(8)} 0 0">
      <div class="cu-bar" style="width:100%;height:${Math.max(h, totalOf(d.tokens) > 0 ? 3 : 0)}%;background:${c.accent};opacity:${0.45 + 0.55 * (i / daily.length)};border-radius:${radius(8)} ${radius(8)} 0 0"></div>
    </div>`;
  }).join('');
  return `<div id="cu-chart" tabindex="0" role="group" aria-label="Daily tokens. Arrow keys step through the days."
      style="--cu-day-active:${c.highlight};--cu-ring:${c.ring};display:flex;gap:2px;align-items:flex-end;touch-action:pan-y;user-select:none;-webkit-user-select:none;border-radius:${radius(8)}">${bars}</div>
    <div id="cu-readout" aria-live="polite" style="display:flex;justify-content:space-between;gap:8px;font-family:${MONO};font-size:0.65rem;color:${c.muted};margin-top:6px">${chartReadout(c, daily, active, showCost)}</div>`;
}

function renderTable(c: ThemeColors, rows: [string, TokenCounts, number | null][], showCost: boolean): string {
  if (rows.length === 0) return mutedNote(c, 'No data.');
  return rows.map(([name, tokens, cost]) => `
    <div style="display:flex;justify-content:space-between;gap:8px;padding:5px 0;border-bottom:1px solid ${c.border};font-size:0.78rem">
      <div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;opacity:0.8" title="${esc(name)}">${esc(name)}</div>
      <div style="flex-shrink:0;font-family:${MONO};font-size:0.72rem;color:${c.muted}">${fmtTokens(totalOf(tokens))}</div>
      ${showCost ? `<div style="flex-shrink:0;width:70px;text-align:right;font-family:${MONO};font-size:0.72rem;color:${c.accent}">${fmtCost(cost)}</div>` : ''}
    </div>`).join('');
}

function renderHistoryNote(c: ThemeColors, note: string | null): string {
  return note ? `<div style="margin:0 0 12px">${errorNote(c, note)}</div>` : '';
}

/** The four stat cards: cost for priced agents, cached input otherwise. */
export function historyStats(history: HistoryData): [string, string][] {
  const t = history.totals;
  const priced = history.priced !== false;
  return [
    ['total tokens', fmtTokens(totalOf(t.tokens))],
    ['output tokens', fmtTokens(t.tokens.output)],
    priced ? ['est. cost', fmtCost(t.cost)] : ['cached input', fmtTokens(t.tokens.cacheRead)],
    ['sessions', String(t.sessions)],
  ];
}

function renderHistory(
  c: ThemeColors, history: HistoryData | null, error: string | null, activeDay: number | null, agentName: string,
): string {
  const title = 'usage history (30 days)';
  if (error) return card(c, title, errorNote(c, error));
  if (!history) return card(c, title, mutedNote(c, 'Loading…'));
  if (history.totals.messages === 0) return card(c, title, mutedNote(c, `No ${agentName} activity found in the last 30 days.`));
  const showCost = history.priced !== false;
  const statCards = `
    <div class="cu-stats">
      ${historyStats(history).map(([label, val]) => `
        <div style="background:${c.surface};border:1px solid ${c.border};border-radius:${radius()};padding:14px">
          <div class="cu-stat-value" style="font-family:${MONO};font-weight:600;letter-spacing:-0.03em">${val}</div>
          <div style="font-size:0.68rem;font-weight:500;color:${c.muted};margin-top:4px;letter-spacing:0.08em;text-transform:uppercase">${label}</div>
        </div>`).join('')}
    </div>`;
  return `
    ${statCards}
    ${card(c, 'daily tokens (30 days)', renderChart(c, history.daily, activeDay, showCost))}
    <div class="cu-split">
      ${card(c, 'by model', renderTable(c, history.byModel.map((m) => [m.model, m.tokens, m.cost]), showCost))}
      ${card(c, 'by project', renderTable(c, history.byProject.slice(0, 10).map((p) => [p.project, p.tokens, p.cost]), showCost))}
    </div>`;
}

function renderPills(c: ThemeColors, agents: AgentId[], current: AgentId): string {
  return `<div class="cu-pills" role="tablist" aria-label="Agent" style="background:${c.pillBar};border-radius:${radius()};--cu-pill-active-bg:${c.bg};--cu-pill-active-fg:${c.text};--cu-pill-ring:${c.pillRing};--cu-pill-shadow:${c.shadow};--cu-pill-fg:${c.muted};--cu-ring:${c.ring}">
    ${agents.map((id) => {
      const on = id === current;
      return `<button type="button" role="tab" class="cu-pill" data-agent="${id}" aria-selected="${on}" tabindex="${on ? 0 : -1}" style="border-radius:${radius(2)}">
        <span style="display:flex;flex-shrink:0">${agentLogo(c, id)}</span><span>${AGENT_NAMES[id]}</span>
      </button>`;
    }).join('')}
  </div>`;
}

// ── Mount / Unmount ─────────────────────────────────────────────────────

// Lucide-style glyphs drawn like the host's built-in tab headers.
const GAUGE_ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20a8 8 0 1 1 8-8"/><path d="M12 12l4-4"/><path d="M12 20v.01"/><path d="M20 12h.01"/><path d="M4 12h.01"/><path d="M6.3 6.3l.01.01"/></svg>';
const ICON = (size: number, paths: string): string => `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const MORE_ICON = ICON(16, '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>');
const GLOBE_ICON = ICON(16, '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>');
const CHIP_GLOBE_ICON = ICON(11, '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>');
const CHEVRON_RIGHT_ICON = ICON(16, '<path d="m9 18 6-6-6-6"/>');
const CHEVRON_LEFT_ICON = ICON(14, '<path d="m15 18-6-6 6-6"/>');
const CHECK_ICON = ICON(16, '<path d="M20 6 9 17l-5-5"/>');
const SEARCH_ICON = ICON(16, '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>');
const REFRESH_ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/></svg>';

// Layout, interaction states and motion that inline styles can't express.
// Colours come from --cu-* properties set inline so they follow the host
// theme. Timing reuses the host's motion tokens (--motion-ease, --motion-fast,
// --motion-base, --motion-slow) with the same values as fallbacks, and every
// animation sits behind prefers-reduced-motion. Breakpoints are container
// queries: the panel is narrower than the screen whenever the sidebar is open.
const EASE = 'var(--motion-ease, cubic-bezier(0.32, 0.72, 0, 1))';
const FAST = 'var(--motion-fast, 160ms)';
const BASE = 'var(--motion-base, 240ms)';
const SLOW = 'var(--motion-slow, 340ms)';
const STYLES = `
  .cu-root { container-type: inline-size; }
  .cu-body { padding: 20px 24px 24px; }
  .cu-nav { padding: 10px 16px 0; overflow-x: auto; scrollbar-width: none; }
  .cu-nav::-webkit-scrollbar { display: none; }
  .cu-pills { display: inline-flex; align-items: center; gap: 2px; padding: 3px; }
  .cu-pill { display: flex; flex-shrink: 0; align-items: center; gap: 6px; padding: 6px 12px; border: 0; background: transparent;
    color: var(--cu-pill-fg); font: inherit; font-size: 0.8rem; font-weight: 500; cursor: pointer; touch-action: manipulation;
    transition: background-color ${FAST} ${EASE}, color ${FAST} ${EASE}, box-shadow ${FAST} ${EASE}, scale ${FAST} ${EASE}; }
  .cu-pill[aria-selected="true"] { background: var(--cu-pill-active-bg); color: var(--cu-pill-active-fg);
    box-shadow: 0 1px 2px 0 var(--cu-pill-shadow), 0 0 0 1px var(--cu-pill-ring); }
  .cu-pill:focus-visible { outline: 2px solid var(--cu-ring); outline-offset: 1px; }
  .cu-stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin-bottom: 12px; }
  .cu-stat-value { font-size: 1.35rem; }
  .cu-gauge + .cu-gauge { margin-top: 14px; }
  .cu-split { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 10px; }
  .cu-actions { position: relative; display: flex; align-items: center; gap: 2px; flex-shrink: 0; }
  /* The host's ghost icon buttons in a tab header. */
  .cu-icon-btn { position: relative; flex-shrink: 0; display: flex; align-items: center; justify-content: center; width: 28px; height: 28px;
    padding: 0; border: 0; border-radius: calc(var(--radius, 0.625rem) - 2px); background: transparent; color: var(--cu-fg);
    cursor: pointer; touch-action: manipulation;
    transition: background-color ${FAST} ${EASE}, color ${FAST} ${EASE}, scale ${FAST} ${EASE}; }
  .cu-icon-btn:disabled { opacity: 0.5; cursor: default; }
  .cu-icon-btn[aria-expanded="true"] { background: var(--cu-hover-bg); }
  .cu-icon-btn:focus-visible, .cu-chip:focus-visible { outline: 1px solid var(--cu-ring); outline-offset: 0; }
  .cu-sub { display: flex; align-items: center; gap: 6px; min-width: 0; margin-top: 2px; }
  .cu-sub > p { margin: 0; min-width: 4em; font-size: 0.75rem; line-height: 1rem; color: var(--cu-muted);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* 18px tall in a 16px line: the negative margin keeps the header from growing when it appears. */
  .cu-chip { display: inline-flex; flex-shrink: 0; align-items: center; gap: 4px; max-width: 62%; height: 18px; margin: -1px 0; padding: 0 7px 0 6px;
    border: 1px solid var(--cu-border); border-radius: 999px; background: transparent; color: var(--cu-muted);
    font: inherit; font-size: 0.6875rem; line-height: 1; cursor: pointer; touch-action: manipulation;
    transition: background-color ${FAST} ${EASE}, color ${FAST} ${EASE}; }
  .cu-chip > svg { flex-shrink: 0; }
  .cu-chip > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* The host's menus (ActionMenu on a PopoverSurface): rounded-lg border bg-popover p-1 shadow-lg. */
  .cu-pop { position: absolute; top: calc(100% + 6px); right: 0; z-index: 50; box-sizing: border-box;
    display: flex; flex-direction: column; width: min(288px, calc(100cqw - 24px)); max-height: 420px; padding: 4px;
    border: 1px solid var(--cu-border); border-radius: var(--radius, 0.625rem);
    background: var(--cu-pop-bg); color: var(--cu-pop-fg); box-shadow: var(--cu-pop-shadow);
    font-size: 0.875rem; line-height: 1.25rem; transform-origin: top right; }
  .cu-pop[hidden] { display: none; }
  .cu-pop[data-closing] { pointer-events: none; }
  .cu-pop:focus { outline: none; }
  .cu-pop > div { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }
  .cu-mi { display: flex; width: 100%; align-items: flex-start; gap: 10px; padding: 6px 10px; border: 0;
    border-radius: calc(var(--radius, 0.625rem) - 2px); background: transparent; color: inherit;
    font: inherit; text-align: left; cursor: pointer; touch-action: manipulation; transition: background-color ${FAST} ${EASE}; }
  .cu-mi:focus { outline: none; }
  .cu-mi:focus-visible { background: var(--cu-hover-bg); }
  .cu-mi-icon { display: flex; flex-shrink: 0; margin-top: 2px; opacity: 0.7; }
  .cu-mi-end { align-self: center; margin-top: 0; opacity: 0.5; }
  .cu-mi-text { flex: 1; min-width: 0; }
  .cu-mi-text > span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cu-mi-desc { margin-top: 2px; font-size: 0.75rem; line-height: 1rem; color: var(--cu-muted); }
  .cu-back { display: flex; align-items: center; gap: 4px; align-self: flex-start; padding: 6px 8px 6px 6px; border: 0;
    border-radius: calc(var(--radius, 0.625rem) - 4px); background: transparent; color: var(--cu-muted);
    font: inherit; font-size: 0.75rem; line-height: 1rem; font-weight: 500; cursor: pointer; touch-action: manipulation;
    transition: background-color ${FAST} ${EASE}, color ${FAST} ${EASE}; }
  .cu-back:focus { outline: none; }
  .cu-back:focus-visible { background: var(--cu-hover-bg); color: var(--cu-pop-fg); }
  /* The host's CommandInput: a search icon and a borderless field over a hairline. */
  .cu-search { display: flex; flex-shrink: 0; align-items: center; gap: 8px; margin: 0 -4px 4px; padding: 0 12px;
    border-bottom: 1px solid var(--cu-border); color: var(--cu-muted); }
  .cu-search > svg { flex-shrink: 0; }
  .cu-search input { flex: 1; min-width: 0; height: 40px; padding: 0; border: 0; outline: none; background: transparent;
    color: var(--cu-pop-fg); font: inherit; font-size: 0.875rem; }
  .cu-search input::placeholder { color: var(--cu-muted); opacity: 1; }
  .cu-list { flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; }
  /* The host's CommandItem: px-2 py-1.5 rounded-sm, bg-accent when highlighted. */
  .cu-opt { display: flex; align-items: center; gap: 8px; padding: 6px 8px; border-radius: calc(var(--radius, 0.625rem) - 4px);
    cursor: pointer; user-select: none; -webkit-user-select: none; }
  .cu-opt[data-active] { background: var(--cu-hover-bg); }
  .cu-check { display: flex; flex-shrink: 0; width: 16px; color: var(--cu-pop-fg); }
  .cu-opt-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cu-opt-label > .cu-mi-desc { display: block; overflow: hidden; text-overflow: ellipsis; }
  .cu-opt-detail { flex-shrink: 0; font-family: ${MONO}; font-size: 0.68rem; color: var(--cu-muted); }
  .cu-sep { flex-shrink: 0; height: 1px; margin: 4px 8px; background: var(--cu-border); }
  .cu-empty { padding: 24px 8px; text-align: center; color: var(--cu-muted); overflow-wrap: anywhere; }
  .cu-day { transition: background-color ${FAST} ${EASE}; }
  .cu-day[data-active] { background: var(--cu-day-active); }
  .cu-day[data-active] > div { opacity: 1 !important; }
  #cu-chart:focus { outline: none; }
  #cu-chart:focus-visible { outline: 1px solid var(--cu-ring); outline-offset: 4px; }
  @media (hover: hover) {
    .cu-icon-btn:not(:disabled):hover, .cu-mi:hover, .cu-back:hover { background: var(--cu-hover-bg); color: var(--cu-hover-fg); }
    .cu-chip:hover { background: var(--cu-hover-bg); color: var(--cu-hover-fg); }
    .cu-pill[aria-selected="false"]:hover { color: var(--cu-pill-active-fg); background: color-mix(in srgb, var(--cu-pill-active-bg) 50%, transparent); }
  }
  @media (prefers-reduced-motion: no-preference) {
    .cu-spin { animation: cu-spin 1s linear infinite; }
    .cu-pill:active, .cu-icon-btn:active:not(:disabled) { scale: 0.97; }
    /* The host's .motion-popover: grows out of the corner nearest its button,
       shrinks back on close; switching to the zone list fades the new view in. */
    .cu-pop[data-open] { animation: cu-pop-in ${BASE} var(--motion-spring, ${EASE}) backwards; }
    .cu-pop[data-closing] { animation: cu-pop-out var(--motion-exit, 140ms) var(--motion-ease-exit, cubic-bezier(0.4, 0, 1, 1)) forwards; }
    .cu-pop .cu-swap { animation: cu-fade ${FAST} ease-out backwards; }
    /* A view that has just arrived: cards rise in one after another, gauges
       and bars grow from zero. Only on arrival, not on the minute re-render. */
    .cu-enter > * { animation: cu-rise ${SLOW} ${EASE} backwards; }
    .cu-enter > :nth-child(2) { animation-delay: 45ms; }
    .cu-enter > :nth-child(3) { animation-delay: 90ms; }
    .cu-enter > :nth-child(n + 4) { animation-delay: 135ms; }
    .cu-enter .cu-fill { transform-origin: left; animation: cu-grow-x ${SLOW} var(--motion-spring, ${EASE}) 120ms backwards; }
    .cu-enter .cu-bar { transform-origin: bottom; animation: cu-grow-y ${BASE} ${EASE} 120ms backwards; }
    .cu-badge { animation: cu-fade ${FAST} ease-out backwards; }
  }
  @keyframes cu-spin { to { transform: rotate(360deg); } }
  @keyframes cu-rise { from { opacity: 0; transform: translateY(6px); } }
  @keyframes cu-grow-x { from { transform: scaleX(0); } }
  @keyframes cu-grow-y { from { transform: scaleY(0); } }
  @keyframes cu-fade { from { opacity: 0; } }
  @keyframes cu-pop-in { from { opacity: 0; scale: 0.96; } 40% { opacity: 1; } }
  @keyframes cu-pop-out { to { opacity: 0; scale: 0.97; } }
  /* A finger is bigger than a 28px button: reach 44px tall without moving anything. */
  @media (pointer: coarse) {
    .cu-icon-btn::after { content: ''; position: absolute; inset: -8px -1px; }
    .cu-chip { position: relative; }
    .cu-chip::after { content: ''; position: absolute; inset: -8px -2px; }
    .cu-opt, .cu-mi { padding-top: 9px; padding-bottom: 9px; }
  }
  @container (max-width: 720px) {
    .cu-split { grid-template-columns: minmax(0, 1fr); }
  }
  @container (max-width: 560px) {
    .cu-body { padding: 16px; }
    .cu-header { padding-left: 16px !important; padding-right: 12px !important; }
    .cu-nav { padding-left: 16px; padding-right: 16px; }
    .cu-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .cu-stat-value { font-size: 1.2rem; }
  }
`;

// ── Time zone menu ──────────────────────────────────────────────────────
// A ⋯ button in the header opens a menu like the host's ActionMenu. Its one
// row, "Time zone", turns the menu into a search field over the zones (the
// host's command list): arrows move, Enter picks, Escape closes. The button,
// the menu and their state live outside the re-rendered header markup, so the
// minute re-render does not close the menu or interrupt typing.

/** Gives each mounted menu its own ids. */
let menuCount = 0;

type MenuFocus = 'item' | 'input' | 'surface' | 'none';

interface ZoneMenuOptions {
  /** The tab: the menu never reaches below it. */
  root: HTMLElement;
  trigger: HTMLButtonElement;
  surface: HTMLElement;
  choices: readonly string[];
  /** The picked zone; '' follows the browser. */
  picked: () => string;
  onPick: (zone: string) => void;
}

interface ZoneMenu {
  /** Opens on the menu or straight on the zone list. `returnFocus`: where focus goes on a keyboard close (the ⋯ button by default). */
  open(view: 'menu' | 'zones', focus: MenuFocus, returnFocus?: () => HTMLElement | null): void;
  close(restoreFocus: boolean): void;
  isOpen(): boolean;
  destroy(): void;
}

const ARRIVAL_MS = 160; // closed sooner than this, the menu just goes
const EXIT_TIMEOUT_MS = 400;
const OFFSETS_TTL_MS = 3_600_000; // offsets change with daylight saving time

function createZoneMenu(o: ZoneMenuOptions): ZoneMenu {
  const { trigger, surface, choices } = o;
  const id = `cu-menu-${++menuCount}`;
  trigger.id = `${id}-button`;
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', 'false');
  surface.id = id;
  surface.className = 'cu-pop';
  surface.tabIndex = -1;
  surface.hidden = true;

  let open = false;
  let openedAt = 0;
  let exitTimer = 0;
  let returnFocus: () => HTMLElement | null = () => trigger;
  /** The pointer that last pressed inside the menu: a finger does not get the keyboard pushed at it. */
  let pointerType = '';
  let list: string[] = [];
  let active = -1;
  let input: HTMLInputElement | null = null;
  let listEl: HTMLElement | null = null;
  let offsets = new Map<string, string>();
  let offsetsAt = 0;

  const reducedMotion = (): boolean => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

  function offsetOf(zone: string): string {
    if (Date.now() - offsetsAt > OFFSETS_TTL_MS) {
      offsets = new Map();
      offsetsAt = Date.now();
    }
    let v = offsets.get(zone);
    if (v === undefined) {
      v = zoneOffset(zone);
      offsets.set(zone, v);
    }
    return v;
  }

  /** Keeps the menu inside the tab, however short it is. */
  function fitHeight(): void {
    const room = o.root.getBoundingClientRect().bottom - surface.getBoundingClientRect().top - 12;
    surface.style.maxHeight = `${Math.max(160, Math.min(420, Math.floor(room)))}px`;
  }

  function setView(role: 'menu' | 'dialog', html: string, swap: boolean): void {
    surface.setAttribute('role', role);
    if (role === 'menu') {
      surface.removeAttribute('aria-label');
      surface.setAttribute('aria-labelledby', trigger.id);
    } else {
      surface.removeAttribute('aria-labelledby');
      surface.setAttribute('aria-label', 'Time zone');
    }
    surface.innerHTML = `<div${swap ? ' class="cu-swap"' : ''}>${html}</div>`;
  }

  function focusIn(focus: MenuFocus): void {
    if (focus === 'item') surface.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    else if (focus === 'input') input?.focus();
    else if (focus === 'surface') surface.focus();
  }

  function showMenu(focus: MenuFocus, swap: boolean): void {
    input = null;
    listEl = null;
    setView('menu', `
      <button type="button" role="menuitem" class="cu-mi" data-zones aria-haspopup="dialog">
        <span class="cu-mi-icon">${GLOBE_ICON}</span>
        <span class="cu-mi-text"><span>Time zone</span><span class="cu-mi-desc">${esc(timeZoneSummary(o.picked()))}</span></span>
        <span class="cu-mi-icon cu-mi-end">${CHEVRON_RIGHT_ICON}</span>
      </button>`, swap);
    focusIn(focus);
  }

  function showZones(focus: MenuFocus, swap: boolean): void {
    setView('dialog', `
      <button type="button" class="cu-back" data-back aria-label="Back to the menu">${CHEVRON_LEFT_ICON}<span>Time zone</span></button>
      <div class="cu-search">${SEARCH_ICON}<input type="text" role="combobox" aria-expanded="true" aria-controls="${id}-list"
        aria-autocomplete="list" aria-label="Search time zones" placeholder="Search time zones…"
        autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="done"></div>
      <div class="cu-list" id="${id}-list" role="listbox" aria-label="Time zones"></div>`, swap);
    input = surface.querySelector('input');
    listEl = surface.querySelector('.cu-list');
    list = filterTimeZones('', choices);
    renderOptions(Math.max(0, list.indexOf(o.picked())));
    focusIn(focus);
  }

  function renderOptions(nextActiveRow: number): void {
    if (!listEl || !input) return;
    const picked = o.picked();
    const browser = browserTimeZone();
    if (list.length === 0) {
      listEl.innerHTML = `<div class="cu-empty">No time zone matches “${esc(input.value.trim())}”.</div>`;
    } else {
      listEl.innerHTML = list.map((zone, i) => {
        const on = zone === picked;
        const label = zone
          ? esc(zoneLabel(zone))
          : `Local time (browser)<span class="cu-mi-desc">${esc(zoneLabel(browser))}</span>`;
        const sep = zone === '' && list.length > 1 ? '<div class="cu-sep" aria-hidden="true"></div>' : '';
        return `<div class="cu-opt" role="option" id="${id}-o${i}" data-i="${i}" aria-selected="${on}">
            <span class="cu-check">${on ? CHECK_ICON : ''}</span>
            <span class="cu-opt-label">${label}</span>
            <span class="cu-opt-detail">${esc(offsetOf(zone || browser))}</span>
          </div>${sep}`;
      }).join('');
    }
    active = -1;
    setActive(list.length ? nextActiveRow : -1, 'start');
  }

  function setActive(i: number, scroll: 'nearest' | 'start' | null = 'nearest'): void {
    if (!listEl || !input) return;
    listEl.querySelector('[data-active]')?.removeAttribute('data-active');
    active = i;
    const el = i >= 0 ? listEl.querySelector<HTMLElement>(`[data-i="${i}"]`) : null;
    if (!el) {
      input.removeAttribute('aria-activedescendant');
      return;
    }
    el.setAttribute('data-active', '');
    input.setAttribute('aria-activedescendant', el.id);
    if (scroll === 'start' && i > 0) {
      // Opened on the picked zone: show it near the top, with a little of what comes before.
      listEl.scrollTop = Math.max(0, el.offsetTop - listEl.offsetTop - el.offsetHeight * 2);
    } else if (scroll === 'start') {
      listEl.scrollTop = 0;
    } else if (scroll) {
      el.scrollIntoView({ block: 'nearest' });
    }
  }

  function pick(zone: string): void {
    // Picking re-renders the header first, so a header chip to return to is the new one.
    o.onPick(zone);
    close(true);
  }

  function onOutsidePointer(e: PointerEvent): void {
    const t = e.target as Element | null;
    if (!t || surface.contains(t) || trigger.contains(t) || t.closest('[data-cu-menu-opener]')) return;
    close(false);
  }

  function onEscape(e: KeyboardEvent): void {
    if (e.key !== 'Escape') return;
    // Spent on the menu: the host's own Escape handlers must not act on it too.
    e.stopPropagation();
    e.preventDefault();
    close(true);
  }

  function openMenu(view: 'menu' | 'zones', focus: MenuFocus, back?: () => HTMLElement | null): void {
    returnFocus = back ?? (() => trigger);
    const swap = open;
    if (!open) {
      open = true;
      openedAt = performance.now();
      window.clearTimeout(exitTimer); // reopened while leaving: stop the exit
      surface.removeEventListener('animationend', onExitEnd);
      surface.removeAttribute('data-closing');
      surface.removeAttribute('aria-hidden');
      surface.inert = false;
      surface.hidden = false;
      surface.setAttribute('data-escape-layer', '');
      surface.setAttribute('data-open', ''); // plays the arrival (cu-pop-in)
      trigger.setAttribute('aria-expanded', 'true');
      trigger.setAttribute('aria-controls', id);
      fitHeight();
      document.addEventListener('pointerdown', onOutsidePointer);
      document.addEventListener('keydown', onEscape);
      window.addEventListener('resize', fitHeight);
    }
    if (view === 'zones') showZones(focus, swap);
    else showMenu(focus, swap);
  }

  function hide(): void {
    window.clearTimeout(exitTimer);
    surface.removeEventListener('animationend', onExitEnd);
    surface.hidden = true;
    surface.removeAttribute('data-closing');
    surface.removeAttribute('aria-hidden');
    surface.inert = false;
    surface.innerHTML = '';
  }

  function onExitEnd(e: AnimationEvent): void {
    if (e.target === surface) hide();
  }

  function close(restoreFocus: boolean): void {
    if (!open) return;
    open = false;
    document.removeEventListener('pointerdown', onOutsidePointer);
    document.removeEventListener('keydown', onEscape);
    window.removeEventListener('resize', fitHeight);
    trigger.setAttribute('aria-expanded', 'false');
    trigger.removeAttribute('aria-controls');
    // A leaving menu is no longer one: nothing should find it as an open layer.
    for (const name of ['data-escape-layer', 'data-open', 'role', 'aria-label', 'aria-labelledby']) surface.removeAttribute(name);
    input = null;
    listEl = null;
    const target = restoreFocus ? (returnFocus() ?? trigger) : null;
    const animate = !reducedMotion() && typeof surface.getAnimations === 'function'
      && performance.now() - openedAt >= ARRIVAL_MS;
    if (animate) {
      surface.inert = true;
      surface.setAttribute('aria-hidden', 'true');
      surface.setAttribute('data-closing', '');
      surface.addEventListener('animationend', onExitEnd);
      exitTimer = window.setTimeout(hide, EXIT_TIMEOUT_MS);
    } else {
      hide();
    }
    target?.focus();
  }

  trigger.addEventListener('click', (e) => {
    if (open) close(false);
    else openMenu('menu', e.detail === 0 ? 'item' : 'none'); // Enter or Space: into the menu
  });
  trigger.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    if (open) focusIn(input ? 'input' : 'item');
    else openMenu('menu', 'item');
  });

  surface.addEventListener('pointerdown', (e) => { pointerType = e.pointerType; });
  // A press on the list must not take focus from the search field (or the keyboard would close on a phone).
  surface.addEventListener('mousedown', (e) => {
    if ((e.target as Element).closest('.cu-list')) e.preventDefault();
  });
  surface.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse') return;
    const row = (e.target as Element).closest<HTMLElement>('[role="option"]');
    if (row) setActive(Number(row.dataset.i), null);
  });
  surface.addEventListener('click', (e) => {
    const t = e.target as Element;
    const byFinger = pointerType === 'touch' && e.detail > 0;
    if (t.closest('[data-zones]')) showZones(byFinger ? 'surface' : 'input', true);
    else if (t.closest('[data-back]')) showMenu(e.detail === 0 ? 'item' : 'surface', true);
    else {
      const row = t.closest<HTMLElement>('[role="option"]');
      if (row) pick(list[Number(row.dataset.i)]);
    }
  });
  surface.addEventListener('input', () => {
    if (!input) return;
    list = filterTimeZones(input.value, choices);
    renderOptions(input.value.trim() ? 0 : Math.max(0, list.indexOf(o.picked())));
  });
  /** In the search field: arrows move the highlighted zone, Enter picks it. */
  function onSearchKey(e: KeyboardEvent): void {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (active >= 0) pick(list[active]);
      return;
    }
    // Home and End stay with the text field's caret.
    if (e.key === 'Home' || e.key === 'End') return;
    const next = nextActive(e.key, active, list.length);
    if (next === null) return;
    e.preventDefault();
    setActive(next);
  }

  /** In the menu: arrows move between its rows; ArrowRight opens the zone list. */
  function onMenuKey(e: KeyboardEvent, t: HTMLElement): void {
    if (e.key === 'ArrowRight' && t.closest('[data-zones]')) {
      e.preventDefault();
      showZones('input', true);
      return;
    }
    const items = Array.from(surface.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    const next = nextActive(e.key, items.indexOf(t), items.length);
    if (next === null) return;
    e.preventDefault();
    items[next].focus();
  }

  surface.addEventListener('keydown', (e) => {
    const t = e.target as HTMLElement;
    if (t.tagName === 'INPUT') onSearchKey(e);
    else if (surface.getAttribute('role') === 'menu') onMenuKey(e, t);
    else if (t.closest('[data-back]') && e.key === 'ArrowDown') {
      e.preventDefault();
      input?.focus();
    }
  });
  // Tabbing out of the menu (or past its button) closes it, as leaving any menu does.
  const onFocusOut = (e: FocusEvent): void => {
    const to = e.relatedTarget as Node | null;
    if (open && to && !surface.contains(to) && !trigger.contains(to)) close(false);
  };
  surface.addEventListener('focusout', onFocusOut);
  trigger.addEventListener('focusout', onFocusOut);

  return {
    open: openMenu,
    close,
    isOpen: () => open,
    destroy() {
      close(false);
      hide();
    },
  };
}

interface Section<L> {
  live: L | null;
  liveError: string | null;
  history: HistoryData | null;
  historyError: string | null;
  /** Shown with the history when the server used another zone than its request asked for. */
  historyNote: string | null;
  /** The zone `history` was loaded for; another zone means it must be reloaded. */
  historyZone: string | null;
}

function section<L>(): Section<L> {
  return { live: null, liveError: null, history: null, historyError: null, historyNote: null, historyZone: null };
}

interface State {
  agents: AgentId[];
  agent: AgentId;
  claude: Section<LiveData>;
  codex: Section<CodexLive>;
  antigravity: { status: AntigravityStatus | null; error: string | null };
  loading: boolean;
  /** Chart day under the pointer, tapped or picked with the keyboard. */
  activeDay: number | null;
  /** Picked IANA time zone; '' follows the browser. */
  timeZone: string;
  /** The next render shows a newly arrived view: animate it in. */
  enter: boolean;
}

/** Badge for the agent in view: plan name, plan codes or tier. */
function agentBadge(state: State): { text: string; title: string | null } | null {
  if (state.agent === 'codex') {
    const live = state.codex.live;
    if (!live?.planName) return null;
    return { text: live.planName, title: live.plan };
  }
  if (state.agent === 'antigravity') {
    const tier = state.antigravity.status?.tier;
    return tier ? { text: tier, title: null } : null;
  }
  return planLabel(state.claude.live);
}

export function mount(container: HTMLElement, api: PluginAPI): void {
  const root = document.createElement('div');
  root.className = 'cu-root';
  Object.assign(root.style, {
    height: '100%', display: 'flex', flexDirection: 'column', boxSizing: 'border-box', fontFamily: SANS,
  });
  // The header and agent switcher stay put; only the body scrolls, and it is
  // reused across renders so its scroll position survives the 60s refresh.
  const header = document.createElement('div');
  header.className = 'cu-header';
  Object.assign(header.style, {
    flexShrink: '0', display: 'flex', alignItems: 'center', justifyContent: 'space-between',
    gap: '12px', padding: '12px 16px',
  });
  const nav = document.createElement('div');
  nav.className = 'cu-nav';
  nav.style.flexShrink = '0';
  const body = document.createElement('div');
  body.className = 'cu-body';
  Object.assign(body.style, { flex: '1', minHeight: '0', overflowY: 'auto', boxSizing: 'border-box' });
  root.append(header, nav, body);
  container.appendChild(root);

  const style = document.createElement('style');
  style.textContent = STYLES;
  container.appendChild(style);

  const state: State = {
    agents: ['claude'], agent: loadAgent() ?? 'claude',
    claude: section<LiveData>(), codex: section<CodexLive>(), antigravity: { status: null, error: null },
    loading: false, activeDay: null, timeZone: loadTimeZone(), enter: true,
  };
  const zone = (): string => effectiveTimeZone(state.timeZone);

  // The header: the title block is re-rendered; the actions keep the ⋯ button
  // and its menu, which outlive every render (see createZoneMenu).
  const titleBlock = document.createElement('div');
  Object.assign(titleBlock.style, { flex: '1', minWidth: '0' });
  const actions = document.createElement('div');
  actions.className = 'cu-actions';
  const refreshSlot = document.createElement('div');
  refreshSlot.style.display = 'contents';
  const moreButton = document.createElement('button');
  moreButton.type = 'button';
  moreButton.className = 'cu-icon-btn';
  moreButton.title = 'More options';
  moreButton.setAttribute('aria-label', 'More options');
  moreButton.innerHTML = MORE_ICON;
  const menuSurface = document.createElement('div');
  actions.append(refreshSlot, moreButton, menuSurface);
  header.append(titleBlock, actions);

  const menu = createZoneMenu({
    root, trigger: moreButton, surface: menuSurface, choices: timeZoneChoices(),
    picked: () => state.timeZone,
    onPick: setTimeZone,
  });

  function setTimeZone(next: string): void {
    if (next === state.timeZone) return;
    state.timeZone = next;
    saveTimeZone(next);
    render(api.context);
    // Day boundaries moved: re-aggregate the history (local files only).
    void loadHistory(state.agent).then(() => render(api.context));
  }

  // The header chip ("Times in Asia/Tokyo") opens the zone list directly.
  titleBlock.addEventListener('click', (e) => {
    if (!(e.target as Element).closest('.cu-chip')) return;
    const byFinger = (e as PointerEvent).pointerType === 'touch';
    menu.open('zones', e.detail === 0 || !byFinger ? 'input' : 'surface',
      () => titleBlock.querySelector<HTMLElement>('.cu-chip'));
  });

  function renderView(c: ThemeColors): string {
    const tz = zone();
    if (state.agent === 'codex') {
      const s = state.codex;
      return renderCodexLive(c, s.live, s.liveError, tz) + renderHistoryNote(c, s.historyNote)
        + renderHistory(c, s.history, s.historyError, state.activeDay, 'Codex');
    }
    if (state.agent === 'antigravity') {
      return renderAntigravity(c, state.antigravity.status, state.antigravity.error, tz);
    }
    const s = state.claude;
    return renderLive(c, s.live, s.liveError, tz) + renderHistoryNote(c, s.historyNote)
      + renderHistory(c, s.history, s.historyError, state.activeDay, 'Claude Code');
  }

  function render(ctx: PluginContext): void {
    const c = themeColors(ctx.theme === 'dark');
    root.style.background = c.bg;
    root.style.color = c.text;
    header.style.borderBottom = `1px solid ${c.border}`;
    // Colours of the header buttons, the chip and the menu.
    const vars: Record<string, string> = {
      '--cu-fg': c.text, '--cu-muted': c.muted, '--cu-border': c.border, '--cu-ring': c.ring,
      '--cu-hover-bg': c.hover, '--cu-hover-fg': c.text,
      '--cu-pop-bg': c.popover, '--cu-pop-fg': c.popoverText, '--cu-pop-shadow': c.popoverShadow,
    };
    for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, value);
    const chip = timeZoneChip(state.timeZone);
    const subtitle = 'Plan limits and 30-day token history' + (state.agents.length > 1 ? '' : ` · ${AGENT_NAMES[state.agent]}`);
    titleBlock.innerHTML = `
      <div style="display:flex;align-items:center;gap:8px;min-width:0">
        <span style="display:flex;flex-shrink:0;color:${c.accent}">${GAUGE_ICON}</span>
        <h3 style="margin:0;flex-shrink:0;font-size:0.875rem;font-weight:600;line-height:1.25rem">Usage</h3>
        ${badge(c, agentBadge(state))}
      </div>
      <div class="cu-sub">
        <p>${subtitle}</p>
        ${chip ? `<button type="button" class="cu-chip" data-cu-menu-opener aria-haspopup="dialog" title="${esc(chip)}. Change the time zone.">${CHIP_GLOBE_ICON}<span>${esc(chip)}</span></button>` : ''}
      </div>`;
    refreshSlot.innerHTML = `
      <button id="cu-refresh" class="cu-icon-btn cu-refresh" type="button" title="Refresh" aria-label="Refresh"${state.loading ? ' disabled' : ''}>
        <span style="display:flex"${state.loading ? ' class="cu-spin"' : ''}>${REFRESH_ICON}</span>
      </button>`;
    refreshSlot.querySelector('#cu-refresh')?.addEventListener('click', () => void load(true));
    nav.style.display = state.agents.length > 1 ? '' : 'none';
    nav.innerHTML = state.agents.length > 1 ? renderPills(c, state.agents, state.agent) : '';
    body.innerHTML = `<div class="cu-view${state.enter ? ' cu-enter' : ''}" role="tabpanel" aria-label="${AGENT_NAMES[state.agent]} usage">${renderView(c)}</div>`;
    state.enter = false;
  }

  // ── Loading ──

  async function loadClaudeLive(): Promise<void> {
    try {
      state.claude.live = (await api.rpc('GET', 'live')) as LiveData;
      state.claude.liveError = null;
    } catch (err) {
      state.claude.live = null;
      state.claude.liveError = (err as Error).message || 'Live usage unavailable.';
    }
  }

  async function loadCodexLive(): Promise<void> {
    try {
      state.codex.live = (await api.rpc('GET', 'codex/live')) as CodexLive;
      state.codex.liveError = null;
    } catch (err) {
      state.codex.live = null;
      state.codex.liveError = (err as Error).message || 'Codex limits unavailable.';
    }
  }

  async function loadAntigravity(): Promise<void> {
    try {
      state.antigravity.status = (await api.rpc('GET', 'antigravity')) as AntigravityStatus;
      state.antigravity.error = null;
    } catch (err) {
      state.antigravity.status = null;
      state.antigravity.error = (err as Error).message || 'Antigravity status unavailable.';
    }
  }

  // Only the latest request per agent may update its history: after a quick
  // zone change, an earlier, slower answer for the old zone is dropped.
  const historySeq: Record<string, number> = {};
  async function loadHistory(agent: AgentId): Promise<void> {
    if (agent === 'antigravity') return;
    const s = agent === 'codex' ? state.codex : state.claude;
    const seq = (historySeq[agent] = (historySeq[agent] ?? 0) + 1);
    const tz = zone();
    try {
      const { history, note } = await fetchHistory(api.rpc, tz, agent === 'codex' ? 'codex/history' : 'history');
      if (seq !== historySeq[agent]) return;
      if (!s.history) state.enter = state.agent === agent;
      Object.assign(s, { history, historyNote: note, historyError: null, historyZone: tz });
    } catch (err) {
      if (seq !== historySeq[agent]) return;
      Object.assign(s, { history: null, historyNote: null, historyError: (err as Error).message || 'History unavailable.', historyZone: tz });
    }
  }

  /** The agent's limits-and-history section; Antigravity has no history. */
  function historySection(agent: AgentId): Section<LiveData> | Section<CodexLive> | null {
    if (agent === 'codex') return state.codex;
    return agent === 'claude' ? state.claude : null;
  }

  function loadLive(agent: AgentId): Promise<void> {
    if (agent === 'codex') return loadCodexLive();
    if (agent === 'antigravity') return loadAntigravity();
    return loadClaudeLive();
  }

  /** `full`: also (re)load the history, with the spinner. The 5-minute poll only refreshes the limits. */
  async function load(full: boolean): Promise<void> {
    const agent = state.agent;
    if (full) {
      state.loading = true;
      render(api.context);
    }
    const s = historySection(agent);
    const needHistory = s !== null && (full || !s.history || s.historyZone !== zone());
    // Sections load and fail independently.
    await Promise.all([loadLive(agent), needHistory ? loadHistory(agent) : Promise.resolve()]);
    if (full) state.loading = false;
    render(api.context);
  }

  function hasData(agent: AgentId): boolean {
    if (agent === 'antigravity') return state.antigravity.status !== null || state.antigravity.error !== null;
    const s = agent === 'codex' ? state.codex : state.claude;
    return (s.live !== null || s.liveError !== null) && s.history !== null && s.historyZone === zone();
  }

  function selectAgent(agent: AgentId, focus: boolean): void {
    if (agent === state.agent) return;
    state.agent = agent;
    state.activeDay = null;
    state.enter = true;
    saveAgent(agent);
    render(api.context);
    if (focus) nav.querySelector<HTMLElement>(`[data-agent="${agent}"]`)?.focus();
    body.scrollTop = 0;
    if (!hasData(agent)) void load(true);
  }

  nav.addEventListener('click', (e) => {
    const pill = (e.target as Element | null)?.closest<HTMLElement>('[data-agent]');
    if (pill) selectAgent(pill.dataset.agent as AgentId, false);
  });
  nav.addEventListener('keydown', (e) => {
    const i = state.agents.indexOf(state.agent);
    let next: number | null = null;
    if (e.key === 'ArrowRight') next = (i + 1) % state.agents.length;
    else if (e.key === 'ArrowLeft') next = (i - 1 + state.agents.length) % state.agents.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = state.agents.length - 1;
    if (next === null) return;
    e.preventDefault();
    selectAgent(state.agents[next], true);
  });

  async function start(): Promise<void> {
    try {
      state.agents = detectedAgents(await api.rpc('GET', 'agents'));
    } catch {
      state.agents = ['claude']; // an older server, or none answered: Claude as before
    }
    if (!state.agents.includes(state.agent)) state.agent = state.agents[0];
    await load(true);
  }

  render(api.context);
  void start();

  // Chart readout. The browser's title tooltips never show on touch screens,
  // so a day is picked by hovering with a mouse, tapping or dragging a finger
  // along the bars, or the arrow keys once the chart has focus.
  let dragging = false;

  const viewHistory = (): HistoryData | null => historySection(state.agent)?.history ?? null;

  function setActiveDay(i: number | null): void {
    if (i === state.activeDay) return;
    state.activeDay = i;
    const chart = body.querySelector('#cu-chart');
    const readout = body.querySelector('#cu-readout');
    const history = viewHistory();
    if (!chart || !readout || !history) return;
    chart.querySelectorAll<HTMLElement>('[data-day]').forEach((el) => {
      el.toggleAttribute('data-active', Number(el.dataset.day) === i);
    });
    readout.innerHTML = chartReadout(themeColors(api.context.theme === 'dark'), history.daily, i, history.priced !== false);
  }

  const inChart = (t: EventTarget | null): boolean => t instanceof Element && t.closest('#cu-chart') !== null;

  // A touch's events keep targeting the element it started on, so look up
  // what is under the finger now. Gaps between bars leave the day unchanged.
  function pickDayAt(e: PointerEvent): void {
    const el = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('[data-day]');
    if (el && body.contains(el)) setActiveDay(Number(el.dataset.day));
  }

  const endDrag = (): void => { dragging = false; };

  body.addEventListener('pointerdown', (e) => {
    if (!inChart(e.target)) {
      setActiveDay(null);
      return;
    }
    dragging = true;
    pickDayAt(e);
  });
  body.addEventListener('pointermove', (e) => {
    if (dragging) {
      pickDayAt(e);
    } else if (e.pointerType === 'mouse') {
      if (inChart(e.target)) pickDayAt(e);
      else setActiveDay(null);
    }
  });
  body.addEventListener('pointerleave', (e) => {
    if (e.pointerType === 'mouse' && !dragging) setActiveDay(null);
  });
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);
  body.addEventListener('keydown', (e) => {
    const history = viewHistory();
    if (!inChart(e.target) || !history) return;
    const last = history.daily.length - 1;
    const cur = state.activeDay;
    let next: number | null;
    if (e.key === 'ArrowLeft') next = cur === null ? last : Math.max(0, cur - 1);
    else if (e.key === 'ArrowRight') next = cur === null ? last : Math.min(last, cur + 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = last;
    else if (e.key === 'Escape') next = null;
    else return;
    e.preventDefault();
    setActiveDay(next);
  });
  body.addEventListener('focusout', (e) => {
    // Ignore the chart being replaced by a re-render.
    if (!dragging && e.target instanceof Element && e.target.isConnected && inChart(e.target)) setActiveDay(null);
  });

  // The agent in view re-fetches its limits every 5 minutes (each server
  // source caches for that long); countdown / "updated" text re-renders every
  // minute without touching the network.
  const poll = window.setInterval(() => void load(false), LIVE_POLL_MS);
  const tick = window.setInterval(() => render(api.context), TICK_MS);
  const unsubscribe = api.onContextChange((ctx) => render(ctx));

  (container as any)._cuCleanup = () => {
    window.clearInterval(poll);
    window.clearInterval(tick);
    window.removeEventListener('pointerup', endDrag);
    window.removeEventListener('pointercancel', endDrag);
    menu.destroy();
    unsubscribe();
  };
}

export function unmount(container: HTMLElement): void {
  (container as any)._cuCleanup?.();
  delete (container as any)._cuCleanup;
  container.innerHTML = '';
}

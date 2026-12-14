// Codex (OpenAI) usage: plan rate-limit windows and per-response token usage.
//
// Two sources, both written by Codex itself:
//
// 1. `codex app-server`'s `account/rateLimits/read` (see codex-app-server.ts):
//    the live windows for a ChatGPT sign-in, camelCase.
// 2. Rollout files, ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl, one JSON
//    object per line. Checked against files written by codex-cli 0.177.4:
//    - `token_usage_record`: one per model response, with `response_id`,
//      `model` and `usage` (input_tokens includes cached_input_tokens;
//      output_tokens includes reasoning_output_tokens);
//    - `event_msg` / `token_count`: the thread's running `total_token_usage`
//      and, when the backend sent them, the account's `rate_limits` at that
//      moment (snake_case, `resets_at` in epoch seconds);
//    - `turn_context` names the turn's model, `session_meta` the cwd.
//    Older Codex versions write no `token_usage_record`; their tokens come from
//    the growth of `total_token_usage` between `token_count` events.

import path from 'node:path';
import type { SessionEntries, UsageEntry } from './history.js';
import type { LiveLimit } from './live.js';
import type { TokenCounts } from './pricing.js';

export interface RateWindow {
  usedPercent: number;
  windowMinutes: number | null;
  /** Epoch seconds. */
  resetsAt: number | null;
}

export interface RateSnapshot {
  limitId: string | null;
  limitName: string | null;
  primary: RateWindow | null;
  secondary: RateWindow | null;
  planType: string | null;
  reachedType: string | null;
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function optNum(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function optStr(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

function readWindow(raw: any): RateWindow | null {
  const used = optNum(raw?.usedPercent ?? raw?.used_percent);
  if (used === null) return null;
  return {
    usedPercent: used,
    windowMinutes: optNum(raw.windowDurationMins ?? raw.window_minutes),
    resetsAt: optNum(raw.resetsAt ?? raw.resets_at),
  };
}

/** A rate-limit snapshot from either source (camelCase or snake_case); null when it has no window. */
export function readSnapshot(raw: any): RateSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const snap: RateSnapshot = {
    limitId: optStr(raw.limitId ?? raw.limit_id),
    limitName: optStr(raw.limitName ?? raw.limit_name),
    primary: readWindow(raw.primary),
    secondary: readWindow(raw.secondary),
    planType: optStr(raw.planType ?? raw.plan_type),
    reachedType: optStr(raw.rateLimitReachedType ?? raw.rate_limit_reached_type),
  };
  return snap.primary || snap.secondary ? snap : null;
}

/** "5h", "Weekly", "2-day": the window's length as a label. */
export function windowLabel(minutes: number | null): string {
  if (!minutes || minutes <= 0) return 'Usage window';
  if (minutes === 10_080) return 'Weekly';
  if (minutes % 1440 === 0) return `${minutes / 1440}-day`;
  if (minutes % 60 === 0) return `${minutes / 60}h window`;
  return `${minutes}m window`;
}

/**
 * The snapshot's windows as gauges, in the same shape as Claude's limits.
 * A window whose reset time has passed shows 0%: it has reset since the
 * snapshot was taken.
 */
export function snapshotLimits(snap: RateSnapshot, nowMs: number): LiveLimit[] {
  const name = snap.limitId && snap.limitId !== 'codex' ? (snap.limitName ?? snap.limitId) : null;
  const windows = [['primary', snap.primary], ['secondary', snap.secondary]] as const;
  return windows.flatMap(([kind, w]) => (w ? [windowLimit(kind, w, snap, name, nowMs)] : []));
}

function windowLimit(kind: string, w: RateWindow, snap: RateSnapshot, name: string | null, nowMs: number): LiveLimit {
  const resetMs = w.resetsAt === null ? null : w.resetsAt * 1000;
  const reset = resetMs !== null && resetMs <= nowMs;
  const percent = reset ? 0 : Math.round(Math.max(0, w.usedPercent));
  const base = windowLabel(w.windowMinutes);
  return {
    kind,
    label: name ? `${base} — ${name}` : base,
    percent,
    severity: snap.reachedType && percent >= 100 ? 'reached' : 'normal',
    resetsAt: resetMs === null || reset ? null : new Date(resetMs).toISOString(),
    model: name,
  };
}

/** ChatGPT plan code → the name shown in the badge ("pro" → "Pro"). */
export function codexPlanName(plan: string | null): string | null {
  if (!plan || plan === 'unknown') return null;
  const names: Record<string, string> = {
    free: 'Free', go: 'Go', plus: 'Plus', pro: 'Pro', prolite: 'Pro Lite', promax: 'Pro Max',
    team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu',
  };
  return names[plan] ?? plan.replace(/_/g, ' ');
}

// ── Rollout parsing ────────────────────────────────────────────────────

/** OpenAI usage → the plugin's token buckets (cached and cache-write input split out of input). */
export function codexTokens(usage: any): TokenCounts {
  const input = num(usage?.input_tokens);
  const cached = num(usage?.cached_input_tokens);
  const written = num(usage?.cache_write_input_tokens);
  return {
    input: Math.max(0, input - cached - written),
    output: num(usage?.output_tokens),
    cacheCreate: written,
    cacheRead: cached,
  };
}

function sumOf(t: TokenCounts): number {
  return t.input + t.output + t.cacheCreate + t.cacheRead;
}

function minus(a: TokenCounts, b: TokenCounts): TokenCounts {
  return {
    input: Math.max(0, a.input - b.input),
    output: Math.max(0, a.output - b.output),
    cacheCreate: Math.max(0, a.cacheCreate - b.cacheCreate),
    cacheRead: Math.max(0, a.cacheRead - b.cacheRead),
  };
}

export interface RolloutData {
  /** Last path segment of the session's cwd. */
  project: string | null;
  entries: UsageEntry[];
  /** Newest rate-limit snapshot in the file, with the time it was recorded. */
  rateLimits: { at: string; snapshot: RateSnapshot } | null;
}

const MARKERS = ['"token_usage_record"', '"token_count"', '"turn_context"', '"session_meta"'];

/** Reads one rollout file line by line. `fileKey` makes ids unique for lines without a response id. */
export class RolloutParser {
  private project: string | null = null;
  private model: string | null = null;
  private readonly records: UsageEntry[] = [];
  private readonly deltas: UsageEntry[] = [];
  private prevTotal: TokenCounts | null = null;
  private rateLimits: RolloutData['rateLimits'] = null;
  private line = 0;

  constructor(private readonly fileKey: string) {}

  push(raw: string): void {
    this.line++;
    if (!MARKERS.some((m) => raw.includes(m))) return; // fast path
    let obj: any;
    try {
      obj = JSON.parse(raw);
    } catch {
      return;
    }
    const p = obj?.payload;
    const ts = typeof obj?.timestamp === 'string' ? obj.timestamp : null;
    if (!p || typeof p !== 'object') return;
    switch (obj.type) {
      case 'session_meta':
        if (this.project === null) this.project = optStr(p.cwd) && (path.basename(p.cwd) || p.cwd);
        break;
      case 'turn_context':
        this.model = optStr(p.model) ?? this.model;
        break;
      case 'token_usage_record':
        this.usageRecord(p, ts);
        break;
      case 'event_msg':
        if (p.type === 'token_count') this.tokenCount(p, ts);
        break;
    }
  }

  private usageRecord(p: any, ts: string | null): void {
    if (!ts || !p.usage) return;
    this.records.push({
      id: optStr(p.response_id) ?? `${this.fileKey}#${this.line}`,
      timestamp: ts,
      model: optStr(p.model) ?? this.model ?? 'unknown',
      tokens: codexTokens(p.usage),
    });
  }

  private tokenCount(p: any, ts: string | null): void {
    const snapshot = readSnapshot(p.rate_limits);
    if (snapshot && ts && (!this.rateLimits || ts >= this.rateLimits.at)) this.rateLimits = { at: ts, snapshot };
    const total = p.info?.total_token_usage;
    if (!total || !ts) return;
    const cur = codexTokens(total);
    // A total that went down starts a new count (e.g. after compaction).
    const prev = this.prevTotal && sumOf(cur) >= sumOf(this.prevTotal) ? this.prevTotal : null;
    const delta = prev ? minus(cur, prev) : cur;
    this.prevTotal = cur;
    if (sumOf(delta) > 0) {
      this.deltas.push({ id: `${this.fileKey}#${this.line}`, timestamp: ts, model: this.model ?? 'unknown', tokens: delta });
    }
  }

  result(): RolloutData {
    return {
      project: this.project,
      // Per-response records when the file has them; otherwise the totals' growth.
      entries: this.records.length > 0 ? this.records : this.deltas,
      rateLimits: this.rateLimits,
    };
  }
}

/** Parses a whole rollout (tests, small files). */
export function parseRollout(text: string, fileKey = 'rollout'): RolloutData {
  const parser = new RolloutParser(fileKey);
  for (const line of text.split('\n')) parser.push(line);
  return parser.result();
}

/** Rollouts → history sessions, and the newest rate-limit snapshot among them. */
export function combineRollouts(files: RolloutData[]): { sessions: SessionEntries[]; rateLimits: RolloutData['rateLimits'] } {
  let rateLimits: RolloutData['rateLimits'] = null;
  const sessions: SessionEntries[] = [];
  for (const f of files) {
    if (f.rateLimits && (!rateLimits || f.rateLimits.at > rateLimits.at)) rateLimits = f.rateLimits;
    if (f.entries.length > 0) sessions.push({ project: f.project ?? '(unknown)', entries: f.entries });
  }
  return { sessions, rateLimits };
}

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findCli, localBin } from './cli.js';
import { RpcError, withRpcProcess } from './jsonrpc.js';
import type { RpcConnection } from './jsonrpc.js';
import type { LiveLimit } from './live.js';

// Google Antigravity (`agy`). Everything here comes from running the user's
// own agy binary; the plugin never reads agy's data directory, token store or
// conversation files, and never talks to Google itself.
//
// What agy 1.5.30 offers, as checked while signed out:
// - `agy usage --json` ("Show account quota usage"). Signed out it exits 1
//   with "Please sign in to view account usage." on stderr. Signed in it
//   prints Google's quota summary (groups of buckets, each with a remaining
//   fraction and a reset time; see parseQuotaSummary). Any other shape is
//   read defensively: any object carrying a remaining fraction or a used
//   percentage becomes a gauge; if none is recognised, agy's own text output
//   (`agy usage`) is shown as it is.
// - `agy acp`: `initialize` advertises `_meta.antigravity.tier`; the tier
//   itself is on a `session/new` or `session/resume` result
//   (`_meta.antigravity.tier.name`), which needs a sign-in. agy keeps every
//   session it creates, even one never prompted (`agy conversations list`
//   shows it as "(untitled)"), and has no `session/close`, so the plugin makes
//   one probe session and resumes it from then on (its id is kept in the
//   plugin's scratch directory), as CloudCLI's own model picker does.
// - No token history: agy reports token usage only on a live chat's ACP
//   stream, and its conversation store is not a documented format.

export const AGY_CACHE_MS = 5 * 60_000;
const TIER_CACHE_MS = 60 * 60_000;
const NOT_SIGNED_IN = 'Not signed in. Run agy in a terminal once and sign in with Google.';

export interface AntigravityStatus {
  installed: boolean;
  version: string | null;
  signedIn: boolean | null;
  tier: string | null;
  limits: LiveLimit[];
  /** agy's own text output, shown when its JSON had no recognisable quota. */
  text: string | null;
  /** Why there is nothing to show (not installed, not signed in, a failure). */
  notice: string | null;
  fetchedAt: number;
}

export function findAgy(env: Record<string, string | undefined> = process.env): string | null {
  return findCli('agy', env, [localBin('agy', env.HOME || os.homedir())]);
}

function run(command: string, args: string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs, cwd: scratchDir(), maxBuffer: 4 * 1024 * 1024, env: process.env }, (err, stdout, stderr) => {
      const errCode = (err as any)?.code;
      let code = 0;
      if (err) code = typeof errCode === 'number' ? errCode : 1;
      resolve({ code, stdout: String(stdout), stderr: String(stderr || (err && !stdout ? err.message : '')) });
    });
  });
}

/** An empty directory of the plugin's own, so agy finds no project settings to load. */
function scratchDir(): string {
  const dir = path.join(os.tmpdir(), 'cloudcli-usage-agy');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    return os.tmpdir();
  }
  return dir;
}

// ── `agy usage --json` ─────────────────────────────────────────────────

function firstString(o: any, keys: string[]): string | null {
  for (const k of keys) if (typeof o?.[k] === 'string' && o[k].trim() !== '') return o[k].trim();
  return null;
}

function firstNumber(o: any, keys: string[]): number | null {
  for (const k of keys) {
    const v = typeof o?.[k] === 'string' && o[k].trim() !== '' ? Number(o[k]) : o?.[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return null;
}

/** ISO string, epoch seconds or ms, or a protobuf Timestamp → ISO; null otherwise. */
export function readTime(v: any): string | null {
  if (typeof v === 'string') {
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return new Date(v < 1e12 ? v * 1000 : v).toISOString();
  if (v && typeof v === 'object' && v.seconds !== undefined) return readTime(Number(v.seconds));
  return null;
}

const LABEL_KEYS = ['displayName', 'display_name', 'label', 'title', 'name', 'modelName', 'model_name', 'model', 'bucket', 'bucketId', 'id'];

/** The percentage used, from a remaining fraction (0..1) or a used percentage; null when neither is there. */
function usedPercent(o: any): number | null {
  const remaining = firstNumber(o, ['remainingFraction', 'remaining_fraction']);
  if (remaining !== null) return (1 - Math.min(1, Math.max(0, remaining))) * 100;
  return firstNumber(o, ['usedPercentage', 'used_percentage', 'usedPercent', 'used_percent', 'percentUsed', 'percent_used']);
}

function readReset(o: any): string | null {
  return readTime(o?.resetTime ?? o?.reset_time ?? o?.resetsAt ?? o?.resets_at ?? o?.resetAt);
}

/**
 * agy names its buckets for what is left ("Weekly Limit Remaining"), but the
 * gauges show what is used, like Claude's and Codex's, so the word goes.
 */
function bucketLabel(bucket: any): string {
  const name = firstString(bucket, LABEL_KEYS) ?? firstString(bucket, ['window']) ?? 'Quota';
  const words = name.split(' ').filter((word) => word !== '');
  if (words.length > 1 && words[0].toLowerCase() === 'remaining') words.shift();
  if (words.length > 1 && words[words.length - 1].toLowerCase() === 'remaining') words.pop();
  return words.join(' ') || name;
}

const asArray = (v: unknown): any[] => (Array.isArray(v) ? v : []);

/** The RetrieveUserQuotaSummaryResponse in agy's JSON (top level, or nested under a key). */
function findQuotaSummary(node: any, depth = 0): any | null {
  if (depth > 4 || node === null || typeof node !== 'object' || Array.isArray(node)) return null;
  if (Array.isArray(node.groups) || Array.isArray(node.buckets)) return node;
  for (const value of Object.values(node)) {
    const found = findQuotaSummary(value, depth + 1);
    if (found) return found;
  }
  return null;
}

/**
 * `agy usage --json` is Google's quota summary: `groups` (a display name and
 * its buckets) and the same buckets again, ungrouped, under `buckets`. Each
 * bucket carries `remainingFraction` (or `remainingAmount`), `resetTime` and
 * `disabled`. A bucket appears once, under its group's name; a disabled one,
 * or one without a fraction to draw, is left out.
 */
function parseQuotaSummary(summary: any): LiveLimit[] {
  const out: LiveLimit[] = [];
  const seenBuckets = new Set<string>();
  const seenRows = new Set<string>();
  const add = (bucket: any, group: string | null) => {
    if (!bucket || typeof bucket !== 'object') return;
    const bucketId = firstString(bucket, ['bucketId', 'bucket_id']);
    if (bucketId) {
      if (seenBuckets.has(bucketId)) return;
      seenBuckets.add(bucketId);
    }
    if (bucket.disabled === true) return;
    const pct = usedPercent(bucket);
    if (pct === null) return;
    const label = group ? `${group} · ${bucketLabel(bucket)}` : bucketLabel(bucket);
    const resetsAt = readReset(bucket);
    const row = `${label}\n${resetsAt}`;
    if (seenRows.has(row)) return;
    seenRows.add(row);
    out.push({ kind: 'quota', label, percent: Math.round(Math.max(0, Math.min(100, pct))), severity: 'normal', resetsAt, model: group });
  };
  for (const group of asArray(summary.groups)) {
    const name = firstString(group, ['displayName', 'display_name', 'name', 'description']);
    for (const bucket of asArray(group?.buckets)) add(bucket, name);
  }
  for (const bucket of asArray(summary.buckets)) add(bucket, null);
  return out;
}

/** Every quota-like object in agy's JSON, as gauges. */
export function parseAgyQuota(json: unknown): LiveLimit[] {
  const summary = findQuotaSummary(json);
  if (summary) {
    const limits = parseQuotaSummary(summary);
    if (limits.length > 0) return limits;
  }
  const out: LiveLimit[] = [];
  const seen = new Set<string>();
  const visit = (node: any, key: string, depth: number) => {
    if (depth > 8 || node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((n) => visit(n, key, depth + 1));
      return;
    }
    const pct = usedPercent(node);
    if (pct !== null) {
      const label = firstString(node, LABEL_KEYS) ?? (key || 'Quota');
      const resetsAt = readReset(node);
      const id = `${label}\n${resetsAt}`;
      if (!seen.has(id)) {
        seen.add(id);
        out.push({ kind: 'quota', label, percent: Math.round(Math.max(0, Math.min(100, pct))), severity: 'normal', resetsAt, model: null });
      }
    }
    for (const [k, v] of Object.entries(node)) {
      if (v && typeof v === 'object') visit(v, k, depth + 1);
    }
  };
  visit(json, '', 0);
  return out;
}

/** True when agy's output says it is not signed in. */
export function isSignedOutMessage(text: string): boolean {
  return /sign in|signed in|not signed|log ?in|authentication required/i.test(text);
}

// ── Tier over ACP ──────────────────────────────────────────────────────

/** `_meta.antigravity.tier.name` from a `session/new` result. */
export function readTier(result: any): string | null {
  const tier = result?._meta?.antigravity?.tier;
  if (typeof tier === 'string' && tier.trim()) return tier.trim();
  return firstString(tier, ['name', 'displayName', 'id']);
}

const PROBE_SESSION_FILE = 'probe-session.json';

function readKeptProbeSession(dir: string): string | null {
  try {
    const kept = JSON.parse(fs.readFileSync(path.join(dir, PROBE_SESSION_FILE), 'utf8'));
    return typeof kept?.sessionId === 'string' && kept.sessionId ? kept.sessionId : null;
  } catch {
    return null;
  }
}

function keepProbeSession(dir: string, sessionId: string): void {
  try {
    fs.writeFileSync(path.join(dir, PROBE_SESSION_FILE), JSON.stringify({ sessionId }));
  } catch {
    // Next time a new probe session is made; nothing else depends on it.
  }
}

/**
 * The tier from the kept probe session (`session/resume`), or from a new one
 * when there is none or agy no longer has it. Returns the session to keep.
 */
export async function readTierFromProbeSession(
  rpc: Pick<RpcConnection, 'request'>,
  cwd: string,
  keptSessionId: string | null,
): Promise<{ tier: string | null; sessionId: string | null }> {
  if (keptSessionId) {
    try {
      const resumed = await rpc.request('session/resume', { sessionId: keptSessionId, cwd, mcpServers: [] }, 50_000);
      return { tier: readTier(resumed), sessionId: keptSessionId };
    } catch (err) {
      // Signed out: no new session would work either.
      if (err instanceof RpcError && isSignedOutMessage(err.message)) throw err;
    }
  }
  const created = await rpc.request('session/new', { cwd, mcpServers: [] }, 50_000);
  return { tier: readTier(created), sessionId: typeof created?.sessionId === 'string' ? created.sessionId : null };
}

async function readTierOverAcp(command: string): Promise<string | null> {
  const cwd = scratchDir();
  return withRpcProcess(command, ['acp'], { cwd, deadlineMs: 60_000 }, async (rpc) => {
    await rpc.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'cloudcli-usage', title: 'CloudCLI Usage plugin', version: '1' },
    }, 30_000);
    const kept = readKeptProbeSession(cwd);
    const { tier, sessionId } = await readTierFromProbeSession(rpc, cwd, kept);
    if (sessionId && sessionId !== kept) keepProbeSession(cwd, sessionId);
    return tier;
  });
}

// ── Status, cached ─────────────────────────────────────────────────────

export class AntigravityCache {
  private last: AntigravityStatus | null = null;
  private nextAllowedAt = 0;
  private inflight: Promise<void> | null = null;
  private tier: { at: number; name: string | null } | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  async get(): Promise<AntigravityStatus> {
    if (this.inflight) await this.inflight;
    else if (!this.last || this.now() >= this.nextAllowedAt) {
      this.inflight = this.refresh().finally(() => { this.inflight = null; });
      await this.inflight;
    }
    return this.last!;
  }

  private async refresh(): Promise<void> {
    const now = this.now();
    this.nextAllowedAt = now + AGY_CACHE_MS;
    const command = findAgy();
    const base: AntigravityStatus = {
      installed: false, version: null, signedIn: null, tier: null, limits: [], text: null, notice: null, fetchedAt: now,
    };
    if (!command) {
      this.last = { ...base, notice: 'The Antigravity CLI (agy) is not installed on this server.' };
      return;
    }
    const version = (await run(command, ['--version'], 15_000)).stdout.trim().split('\n')[0] || null;
    const json = await run(command, ['usage', '--json'], 45_000);
    const status: AntigravityStatus = { ...base, installed: true, version };
    if (json.code !== 0) {
      const message = (json.stderr || json.stdout).replace(/^Error:\s*/i, '').trim();
      if (isSignedOutMessage(message)) {
        this.last = { ...status, signedIn: false, notice: NOT_SIGNED_IN };
      } else {
        this.nextAllowedAt = now + 60_000;
        const reason = message || `exit code ${json.code}`;
        this.last = { ...status, notice: `agy usage failed: ${reason}` };
      }
      return;
    }
    status.signedIn = true;
    try {
      status.limits = parseAgyQuota(JSON.parse(json.stdout));
    } catch {
      status.limits = [];
    }
    if (status.limits.length === 0) {
      const text = await run(command, ['usage'], 45_000);
      status.text = text.code === 0 && text.stdout.trim() ? text.stdout.trim().slice(0, 4000) : null;
      if (!status.text) status.notice = 'agy usage returned no quota this plugin can show.';
    }
    status.tier = await this.readTier(command, now);
    this.last = status;
  }

  private async readTier(command: string, now: number): Promise<string | null> {
    if (this.tier && now - this.tier.at < TIER_CACHE_MS) return this.tier.name;
    let name: string | null = null;
    try {
      name = await readTierOverAcp(command);
    } catch (err) {
      // Not signed in, or an agy without the tier: the badge just stays empty.
      if (!(err instanceof RpcError)) name = this.tier?.name ?? null;
    }
    this.tier = { at: now, name };
    return name;
  }
}

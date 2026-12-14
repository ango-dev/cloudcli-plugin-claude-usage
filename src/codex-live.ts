import { codexPlanName, readSnapshot, RateSnapshot, snapshotLimits } from './codex.js';
import { RpcError, withRpcProcess } from './jsonrpc.js';
import type { LiveLimit } from './live.js';

// Live Codex limits from `codex app-server` (account/read and
// account/rateLimits/read, schema of @openai/codex 0.177.4), with the newest
// snapshot recorded in the rollouts as the fallback. Codex calls ChatGPT's
// backend for these, so the answer is cached like Claude's.

export const CODEX_LIVE_CACHE_MS = 5 * 60_000;
const CODEX_RETRY_MS = 60_000;

export interface CodexLive {
  /** Where the limits come from: Codex now, or the last turn's rollout. */
  source: 'app-server' | 'rollout' | null;
  plan: string | null;
  planName: string | null;
  limits: LiveLimit[];
  /** When the shown limits were read (ms epoch), null when there are none. */
  fetchedAt: number | null;
  /** Why the live read was not used, or why there are no limits. */
  notice: string | null;
  /** Credits line ("Credits: 120"), when the account has credits. */
  credits: string | null;
}

export interface AppServerReading {
  plan: string | null;
  accountType: string | null;
  snapshots: RateSnapshot[];
  credits: string | null;
}

/** Normalizes the two answers; exported for tests. */
export function readAppServerAnswers(account: any, limits: any): AppServerReading {
  const acct = account?.account;
  const byId = limits?.rateLimitsByLimitId;
  const raw: unknown[] = byId && typeof byId === 'object' ? Object.values(byId) : [limits?.rateLimits];
  const snapshots = raw.map(readSnapshot).filter((s): s is RateSnapshot => s !== null);
  // The `codex` bucket first, as Codex's own /status lists it.
  snapshots.sort((a, b) => Number(b.limitId === 'codex') - Number(a.limitId === 'codex'));
  const creditsRaw = limits?.rateLimits?.credits;
  let credits: string | null = null;
  if (creditsRaw?.unlimited) credits = 'Credits: unlimited';
  else if (creditsRaw?.hasCredits && typeof creditsRaw.balance === 'string') credits = `Credits: ${creditsRaw.balance}`;
  return {
    plan: (typeof acct?.planType === 'string' ? acct.planType : null) ?? snapshots[0]?.planType ?? null,
    accountType: typeof acct?.type === 'string' ? acct.type : null,
    snapshots,
    credits,
  };
}

/** Plain-language reason for a failed live read. */
export function explainAppServerError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (err instanceof RpcError && /auth/i.test(msg)) return 'Codex is not signed in with a ChatGPT account.';
  if (/ENOENT/.test(msg)) return 'The codex command could not be started.';
  return `Codex could not read the limits: ${msg}`;
}

async function readFromAppServer(command: string): Promise<AppServerReading> {
  return withRpcProcess(command, ['app-server'], { deadlineMs: 25_000 }, async (rpc) => {
    await rpc.request('initialize', {
      clientInfo: { name: 'cloudcli-usage', title: 'CloudCLI Usage plugin', version: '1' },
      capabilities: {},
    }, 15_000);
    rpc.notify('initialized', {});
    const account = await rpc.request('account/read', {}, 15_000);
    if (account?.account?.type && account.account.type !== 'chatgpt') {
      return readAppServerAnswers(account, null);
    }
    const limits = await rpc.request('account/rateLimits/read', { excludeResetCreditDetails: true }, 20_000);
    return readAppServerAnswers(account, limits);
  });
}

/** Caches the app-server reading; concurrent callers share one process. */
export class CodexLiveCache {
  private last: { at: number; reading: AppServerReading } | null = null;
  private failure: string | null = null;
  private nextAllowedAt = 0;
  private inflight: Promise<void> | null = null;

  constructor(
    private readonly read: (command: string) => Promise<AppServerReading> = readFromAppServer,
    private readonly now: () => number = Date.now,
  ) {}

  async get(command: string | null): Promise<{ at: number; reading: AppServerReading } | { error: string }> {
    if (!command) return { error: 'No codex command on the server\'s PATH to ask for live limits.' };
    if (this.inflight) await this.inflight;
    else if (this.now() >= this.nextAllowedAt) {
      this.inflight = this.refresh(command).finally(() => { this.inflight = null; });
      await this.inflight;
    }
    if (this.failure || !this.last) return { error: this.failure ?? 'No reading yet.' };
    return this.last;
  }

  private async refresh(command: string): Promise<void> {
    const now = this.now();
    try {
      this.last = { at: now, reading: await this.read(command) };
      this.failure = null;
      this.nextAllowedAt = now + CODEX_LIVE_CACHE_MS;
    } catch (err) {
      this.failure = explainAppServerError(err);
      this.nextAllowedAt = now + CODEX_RETRY_MS;
    }
  }
}

/** Combines the live reading (or its failure) with the newest rollout snapshot. */
export function buildCodexLive(
  live: { at: number; reading: AppServerReading } | { error: string },
  rollout: { at: string; snapshot: RateSnapshot } | null,
  nowMs: number,
): CodexLive {
  let why: string | null = 'error' in live ? live.error : null;
  if ('reading' in live) {
    const { reading } = live;
    const limits = reading.snapshots.flatMap((s) => snapshotLimits(s, nowMs));
    let notice: string | null = null;
    if (reading.accountType && reading.accountType !== 'chatgpt') {
      notice = 'Codex is signed in with an API key: plan limits only apply to ChatGPT sign-ins.';
    } else if (limits.length === 0) {
      notice = 'Codex reported no rate-limit windows for this account.';
    }
    if (limits.length > 0 || !rollout) {
      return {
        source: 'app-server', plan: reading.plan, planName: codexPlanName(reading.plan), limits,
        fetchedAt: live.at, notice, credits: reading.credits,
      };
    }
    why = notice;
  }
  if (rollout) {
    const at = Date.parse(rollout.at);
    return {
      source: 'rollout',
      plan: rollout.snapshot.planType,
      planName: codexPlanName(rollout.snapshot.planType),
      limits: snapshotLimits(rollout.snapshot, nowMs),
      fetchedAt: Number.isFinite(at) ? at : null,
      notice: why,
      credits: null,
    };
  }
  return {
    source: null, plan: null, planName: null, limits: [], fetchedAt: null,
    notice: why ? `${why} No Codex turn in the last 30 days recorded limits either.` : 'No limit data available.',
    credits: null,
  };
}

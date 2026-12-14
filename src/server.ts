import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { parseCredentials, LiveCache, LiveResult, Credentials } from './live.js';
import { findOAuthToken, SETUP_TOKEN_NOTICE, setupTokenLive } from './oauth-token.js';
import { PlanNameCache } from './profile.js';
import { aggregate, isValidTimeZone } from './history.js';
import { loadSessions } from './transcripts.js';
import { combineRollouts } from './codex.js';
import { loadRollouts } from './codex-scan.js';
import { buildCodexLive, CodexLiveCache } from './codex-live.js';
import { AntigravityCache, findAgy } from './antigravity.js';
import { exists, findCli, localBin } from './cli.js';

const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
// CloudCLI starts plugin servers with only PATH and HOME, so these are
// normally the defaults.
const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const AGY_DIR = path.join(os.homedir(), '.gemini', 'antigravity-cli');
const DAY_MS = 86_400_000;
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile';

function oauthHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    'anthropic-beta': 'oauth-2025-04-20',
    'Content-Type': 'application/json',
  };
}

// ── /live ──────────────────────────────────────────────────────────────

/** Local, no-network checks — never throttled, so a fresh login shows up immediately. */
function readCredentials(): Credentials {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(CLAUDE_DIR, '.credentials.json'), 'utf-8');
  } catch {
    // No credentials file. A `claude setup-token` sign-in has none either:
    // getLive() answers it with a notice rather than "not signed in" (see oauth-token.ts).
    if (findOAuthToken(process.env, CLAUDE_DIR)) {
      throw Object.assign(new Error(SETUP_TOKEN_NOTICE), { status: 404, setupToken: true });
    }
    throw Object.assign(new Error('No Claude Code credentials found — sign in with the claude CLI first.'), { status: 404 });
  }
  let credsJson: unknown;
  try {
    credsJson = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('No Claude Code credentials found — sign in with the claude CLI first.'), { status: 404 });
  }
  const creds = parseCredentials(credsJson, Date.now());
  if (!creds) throw Object.assign(new Error('Unrecognized credentials file format.'), { status: 500 });
  if (creds.expired) {
    throw Object.assign(new Error('OAuth token expired — run claude to refresh it, then retry.'), { status: 401 });
  }
  return creds;
}

// The endpoint is shared with Claude Code's own /usage screen and rate-limits
// after only a few calls, so LiveCache polls it at most every 5 minutes and
// backs off on 429 (see live.ts).
const liveCache = new LiveCache(async () => {
  const creds = readCredentials();
  const res = await fetch(USAGE_URL, {
    headers: oauthHeaders(creds.accessToken),
    signal: AbortSignal.timeout(10_000),
  });
  return {
    status: res.status,
    retryAfter: res.headers.get('retry-after'),
    body: res.ok ? await res.json() : null,
    plan: creds.plan,
    tier: creds.tier,
  };
});

// The plan's display name ("Ultra") is not in the credentials file; see profile.ts.
const planNames = new PlanNameCache(async (accessToken) => {
  const res = await fetch(PROFILE_URL, {
    headers: oauthHeaders(accessToken),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Profile endpoint returned HTTP ${res.status}.`);
  return res.json();
});

async function getLive(): Promise<LiveResult & { planName: string | null; notice?: string }> {
  let creds: Credentials;
  try {
    creds = readCredentials();
  } catch (err: any) {
    if (err?.setupToken) return setupTokenLive(Date.now()); // nothing is fetched
    // Not signed in, or the token expired: a normal answer carrying the reason,
    // because the host's rpc() drops an error answer's body ("RPC error 404").
    if (err?.status === 404 || err?.status === 401) return { ...setupTokenLive(Date.now()), notice: String(err.message) };
    throw err;
  }
  const [live, planName] = await Promise.all([liveCache.get(), planNames.get(creds.accessToken)]);
  return { ...live, planName };
}

// ── /history ───────────────────────────────────────────────────────────

async function getHistory(days: number, timeZone: string) {
  const agg = aggregate(await loadSessions(path.join(CLAUDE_DIR, 'projects')), days, Date.now(), timeZone);
  return { ...agg, timeZone };
}

// ── Codex ──────────────────────────────────────────────────────────────

const findCodex = () => findCli('codex', process.env, [localBin('codex')]);
const codexLive = new CodexLiveCache();

/** Rollouts touched in the window, plus a day either side for time zones. */
function codexRollouts(days: number) {
  return loadRollouts(CODEX_HOME, Date.now() - (days + 2) * DAY_MS);
}

async function getCodexLive() {
  const [live, rollouts] = await Promise.all([codexLive.get(findCodex()), codexRollouts(30)]);
  return buildCodexLive(live, combineRollouts(rollouts).rateLimits, Date.now());
}

async function getCodexHistory(days: number, timeZone: string) {
  const { sessions } = combineRollouts(await codexRollouts(days));
  // No per-token prices for Codex: ChatGPT plans are not billed per token, and
  // a guessed API price would be presented as more than it is.
  const agg = aggregate(sessions, days, Date.now(), timeZone, () => null);
  return { ...agg, timeZone, priced: false };
}

// ── Antigravity ────────────────────────────────────────────────────────

const antigravity = new AntigravityCache();

// ── Agents ─────────────────────────────────────────────────────────────

/** Which agents this machine has: installed CLI or local data. Cheap, no processes started. */
function getAgents() {
  return {
    agents: [
      { id: 'claude', detected: exists(CLAUDE_DIR) },
      { id: 'codex', detected: exists(CODEX_HOME) || findCodex() !== null },
      { id: 'antigravity', detected: exists(AGY_DIR) || findAgy() !== null },
    ],
  };
}

// ── HTTP wiring ────────────────────────────────────────────────────────

function readDays(url: URL): number {
  return Math.min(Math.max(Number(url.searchParams.get('days')) || 30, 1), 365);
}

/** Optional IANA zone for the day boundaries; UTC when absent or unknown to this Node. */
function readZone(url: URL): string {
  const asked = url.searchParams.get('tz') || 'UTC';
  return isValidTimeZone(asked) ? asked : 'UTC';
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/live') {
      res.end(JSON.stringify(await getLive()));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/history') {
      // `timeZone` in the response says which zone the days are dates in.
      res.end(JSON.stringify(await getHistory(readDays(url), readZone(url))));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/agents') {
      res.end(JSON.stringify(getAgents()));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/codex/live') {
      res.end(JSON.stringify(await getCodexLive()));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/codex/history') {
      res.end(JSON.stringify(await getCodexHistory(readDays(url), readZone(url))));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/antigravity') {
      res.end(JSON.stringify(await antigravity.get()));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'Not found' }));
  } catch (err: any) {
    res.writeHead(typeof err?.status === 'number' ? err.status : 500);
    res.end(JSON.stringify({ error: err?.message ?? 'Internal error' }));
  }
});

server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  if (addr && typeof addr !== 'string') {
    // Signal readiness to the host — this JSON line is required
    console.log(JSON.stringify({ ready: true, port: addr.port }));
  }
});

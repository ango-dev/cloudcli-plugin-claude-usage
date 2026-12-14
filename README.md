<div align="center">
  <img src="https://raw.githubusercontent.com/siteboon/claudecodeui/main/public/logo.svg" alt="CloudCLI" width="64" height="64">
  <h1>Claude Usage</h1>
  <p>A coding-agent usage plugin (Claude Code, Codex, Google Antigravity) for <a href="https://cloudcli.ai">CloudCLI Cloud</a> and <a href="https://github.com/siteboon/claudecodeui">CloudCLI UI</a></p>
</div>

<p align="center">
  <a href="https://cloudcli.ai">CloudCLI Cloud</a> · <a href="https://discord.gg/buxwujPNRE">Discord</a> · <a href="https://github.com/siteboon/claudecodeui/issues">Bug Reports</a> · <a href="https://cloudcli.ai/docs/plugin-overview">Plugin Docs</a>
</p>

<p align="center">
  <a href="https://cloudcli.ai"><img src="https://img.shields.io/badge/☁️_CloudCLI_Cloud-Try_Now-0066FF?style=for-the-badge" alt="CloudCLI Cloud"></a>
  <a href="https://discord.gg/buxwujPNRE"><img src="https://img.shields.io/badge/Discord-Join%20Community-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="Join our Discord"></a>
</p>

---

> **About this fork:** a fork of [HandyS11/cloudcli-plugin-claude-usage](https://github.com/HandyS11/cloudcli-plugin-claude-usage),
> made for [ango-dev/claudecodeui](https://github.com/ango-dev/claudecodeui), a build of CloudCLI that runs
> Claude Code, Codex and Google Antigravity. HandyS11 merged this fork's restyle upstream
> ([#8](https://github.com/HandyS11/cloudcli-plugin-claude-usage/pull/8)); this fork tracks upstream and adds:
> the tab is called **Usage**, and it shows **Codex** and **Antigravity** next to Claude Code, with a switcher
> between them. The plugin itself, and everything about Claude Code below, is HandyS11's work; its name
> (`claude-usage`), author credit and licence are kept.

> **AI use:** this fork's changes (the restyle, phone layout, chart readout, and the Codex and Antigravity
> support) were written with an AI coding assistant, Claude Code. They were checked with the build, the tests
> and screenshots in light and dark mode, but may still contain mistakes.

![Claude Usage plugin running in a CloudCLI tab: plan-limit gauges, 30-day token chart, and per-model/per-project cost breakdowns](banner.png)

# Claude Usage — CloudCLI Plugin

Shows the usage of your coding agents in a CloudCLI **Usage** tab. The tab lists
the agents it finds on the server (their CLI is installed or their data folder
exists) in a switcher like the host's own tab strip; the choice is remembered
per browser.

| Agent | Plan limits | 30-day history |
|---|---|---|
| Claude Code | Live, from Anthropic's usage endpoint | Tokens and estimated cost, from `~/.claude` transcripts |
| Codex | Live from `codex app-server`, or as recorded by your last Codex turn | Tokens (no cost), from `~/.codex` rollouts |
| Antigravity | From `agy usage`, when agy is signed in | Not available (see below) |

### Claude Code

- **Live plan limits** — session (5h window), weekly, and per-model utilization
  gauges with severity coloring and reset countdowns, straight from the same
  endpoint that powers Claude Code's `/usage` screen. Auto-refreshes every
  5 minutes (the endpoint is strictly rate-limited, see below).
- **30-day history** — daily token bar chart, totals (tokens / estimated cost /
  sessions), and per-model / per-project breakdowns, parsed locally from
  `~/.claude/projects/**/*.jsonl` transcripts.
- **Time zone** — reset times (`HH:MM`, with the date when it is not today)
  and the history's day boundaries follow the browser's time zone by default.
  To use another, open the **⋯** menu in the tab header, choose **Time zone**
  and search for it (`berlin`, `new york`; arrows and Enter work too); **Local
  time (browser)** at the top of the list follows the browser again. While
  another zone is in use, the header says so ("Times in Asia/Tokyo"; click it to
  change). The choice is remembered per browser and applies to every agent.

### Codex

- **Rate limits** — the 5-hour and weekly windows of a ChatGPT plan (and any
  other metered limit, by name), with used percentage and reset time. Read live
  with `codex app-server` (`account/read`, `account/rateLimits/read`) when a
  `codex` command is on the server's PATH (or in `~/.local/bin`) and signed in
  with ChatGPT, at most every 5 minutes. Otherwise the plugin shows the windows
  Codex recorded with your last turn (the `rate_limits` of the newest
  `token_count` event in your rollouts), marked "recorded N ago, not read live"
  with the reason. A window whose reset time has passed shows 0%.
- **30-day history** — the same chart, totals and per-model / per-project
  tables as for Claude Code, from `~/.codex/sessions/**/rollout-*.jsonl` and
  `~/.codex/archived_sessions` (`$CODEX_HOME` if the plugin server has it). Each
  model response's `token_usage_record` is counted once (by response id); rollouts
  of older Codex versions without those records are counted from the growth of
  `total_token_usage`. The stat cards show cached input instead of a cost: ChatGPT
  plans aren't billed per token, and the plugin has no reliable per-token price
  for Codex's models, so it does not guess one.

### Antigravity

- **Quota** — from `agy usage --json` (agy's own "Show account quota usage"
  command), every 5 minutes. Its JSON is Google's quota summary: groups of
  buckets (a remaining fraction and a reset time each). Each bucket is drawn as
  a gauge of the share used, like Claude's and Codex's, named with its group
  ("Gemini models · Weekly Limit"); disabled buckets and ones without a fraction
  are left out. Other quota-like JSON is read defensively, and if the plugin
  does not recognise the JSON, agy's own text output (`agy usage`) is shown as
  it is. The plan tier in the badge comes from agy over ACP
  (`_meta.antigravity.tier` on a session result). agy keeps every session it
  creates and has no way to close one, so the plugin makes a single probe
  session and resumes it on every later lookup (at most once an hour).
- **History** — not available, and the tab says so instead of showing numbers:
  agy reports token counts only on a running chat's ACP stream, and its
  conversation store is not a documented format. The plugin only runs the
  `agy` binary; it never reads agy's sign-in, token store or conversation files.

## Installation

Open **Settings > Plugins** in CloudCLI UI, paste this repository's URL, and
click **Install**. Or manually:

```bash
git clone https://github.com/ango-dev/cloudcli-plugin-claude-usage.git ~/.claude-code-ui/plugins/claude-usage
cd ~/.claude-code-ui/plugins/claude-usage
npm install && npm run build
```

## How it works

The backend subprocess (`dist/server.js`) exposes these endpoints via the host's
RPC proxy (every answer is a normal 200 with the reason inside, because the
host's `rpc()` drops the body of an error answer):

- `GET /agents` — which agents the server has (cheap: no process is started).
- `GET /codex/live`, `GET /codex/history?days=30&tz=…` — Codex, as above.
- `GET /antigravity` — agy's install, sign-in, tier and quota, as above.

Claude Code's endpoints are HandyS11's:

- `GET /live` — reads the OAuth token from `~/.claude/.credentials.json` and
  calls `https://api.anthropic.com/api/oauth/usage` (cached 5 minutes). It never
  writes to the credentials file and never uses the refresh token; if the token
  is expired it asks you to run `claude` to refresh it. The plan badge shows the
  plan's display name (e.g. "Ultra") from `https://api.anthropic.com/api/oauth/profile`
  (cached 1 hour per token), since the credentials file only holds internal codes
  like `max` / `max_20x`; those codes are the fallback and the badge's hover text.
- `GET /history?days=30&tz=Asia/Shanghai` — parses local session transcripts (deduped by message
  id, cached by file mtime) and aggregates tokens and estimated cost by day,
  model, and project. Days are calendar dates in `tz` (an IANA zone). When it is
  omitted or unknown to the server's Node, days are UTC dates; the response's
  `timeZone` says which zone was used, and the tab notes a fallback. Costs use a bundled price table; unknown models show "—".

Both sections fail independently — no credentials still shows history, and
vice-versa.

> **Note:** the usage endpoint is unofficial and may change; the live section
> degrades gracefully if it does.

### Rate limiting

The usage endpoint allows only a handful of requests per window, and that
budget is shared with Claude Code's own `/usage` screen and statusline (see
[anthropics/claude-code#30930](https://github.com/anthropics/claude-code/issues/30930)).
To stay well under it, the plugin:

- calls the endpoint at most once every 5 minutes, no matter how many tabs are
  open or how often you click refresh (concurrent requests share one call);
- on HTTP 429 honors `Retry-After` when present, otherwise backs off
  5 → 10 → 20 → 40 → 60 minutes between attempts;
- keeps showing the last good reading (marked as stale, with the reason) while
  it waits, instead of blanking the gauges.

### Signing in with a setup token

Servers and containers often sign Claude Code in with `CLAUDE_CODE_OAUTH_TOKEN`
(a long-lived token from `claude setup-token`) and have no
`~/.claude/.credentials.json`. When that file is missing, the plugin looks for the
token in:

1. its own environment;
2. `env.CLAUDE_CODE_OAUTH_TOKEN` in `$CLAUDE_CONFIG_DIR/settings.json`
   (default `~/.claude/settings.json`). CloudCLI starts plugin servers without
   the variable, so if you only pass it to the CloudCLI process, add it there too.

The value `empty` counts as unset. If the credentials file exists, it is used
as before and the token is ignored.

Live plan limits are not available for this sign-in: the usage endpoint
answers setup tokens with HTTP 429. The token is only detected, never sent:
the live section says the limits aren't available for a setup-token sign-in
(instead of "No Claude Code credentials found"), and the history works as usual.

## Development

```bash
npm install
npm test        # tsc + node --test dist/
npm run lint    # ESLint + typescript-eslint + sonarjs rules
npm run dev     # tsc --watch
```

## License

MIT

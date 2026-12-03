# Quota Pill

A floating macOS pill that shows how much of your GitHub Copilot, Codex, Claude Code, Antigravity, and Cursor quotas you have used.

<img src="docs/images/quota-pill-expanded.png" width="328" alt="Expanded Quota Pill on macOS with example usage, reset times, the Copilot extra budget, and the Antigravity AI credit activity link.">

Each number in the top row is the fullest window for that harness, in %. `–` means the source is currently unavailable, and `!` means an error occurred. Numbers are blue, turn orange at 80%, and red at 95%. When a threshold is crossed, macOS shows one notification per threshold in each reset cycle.

The pill stays visible over full-screen apps. Hover over it to see usage details. Click a section to open that service's usage page, or click the Antigravity heading to open its app. You can drag the pill, and its position is saved. The ↻ in the footer refreshes all sources, while the ↻ shown when hovering over a section refreshes only that harness. For Codex and Claude Code, this rereads local usage data. New measurements appear after the respective tool records them. Right-click offers "Refresh now" and "Quit".

You only need the harnesses you actually use. The others show `–`.

## Requirements

- macOS 15 or later. On macOS 26 the pill uses Liquid Glass; earlier versions get a blurred background.
- [Bun](https://bun.sh).
- Xcode 26 or its Command Line Tools (`xcode-select --install`), for Swift 6.2. Xcode 26 needs macOS 15.6 or later.

## Installation

```sh
git clone https://github.com/faelplg/quota-pill.git
cd quota-pill
bun install
bun run install-pill
```

`install-pill` builds the app and registers a LaunchAgent (`~/Library/LaunchAgents/org.quota-pill.agent.plist`) that starts it at login and restarts it after a crash, but respects "Quit". Installation and uninstallation also remove older Quota Pill agents pointing to the same checkout.

The pill runs from the checkout, so keep the folder where it is. If you move it, run `bun run install-pill` again. To update, pull and reinstall:

```sh
git pull
bun install
bun run install-pill
```

To remove it:

```sh
bun run uninstall-pill
```

### Claude Code plugin

Claude Code reports your plan usage only to code running inside it, so the Claude Code numbers come from a small plugin in this repository. Install it once:

```sh
claude plugin marketplace add faelplg/quota-pill
claude plugin install quota-pill@quota-pill
```

Inside a session, `/plugin marketplace add faelplg/quota-pill` and `/plugin install quota-pill@quota-pill` do the same. Claude Code keeps a copy of the installed version, so update it when the plugin changes:

```sh
claude plugin marketplace update quota-pill
claude plugin update quota-pill@quota-pill
```

If your Claude Code settings are managed declaratively (for example with Nix), load the plugin straight from your checkout instead. It then updates with `git pull`:

```json
{
  "env": { "CLAUDE_CODE_PLUGIN_DIRS": "/path/to/quota-pill/plugins/quota-pill" }
}
```

The plugin is a [mod](https://code.claude.com/docs/en/plugins/mods/overview) with one hook. After each turn, and whenever a plan window moves, it writes the windows Claude Code measured to `~/Library/Caches/quota-pill/claude-rate-limits.json`. It needs no credentials and makes no network requests. Tested end to end with Claude Code 2.1.286, and CI checks it against 2.1.296. To remove it, run `claude plugin uninstall quota-pill@quota-pill`.

## Sources

Claude Code mods and GitHub's billing reports are documented interfaces. The other usage sources rely on local formats or private APIs that may change. Each adapter fails independently and shows what happened in the pill.

| Harness | Source | Setup |
| --- | --- | --- |
| Copilot | `gh api /copilot_internal/user` for plan limits, plus [GitHub billing reports](https://docs.github.com/en/rest/billing/usage) for extra spend | Install the [GitHub CLI](https://cli.github.com) and run `gh auth login`. The pill shows AI Credits on usage-based plans and premium requests on legacy plans. If `gh` requests the `user` scope for billing, run `gh auth refresh -h github.com -s user`. |
| Codex | Latest `rate_limits` event in `~/.codex/sessions` (or `$CODEX_HOME`) | None. Updates only when you use Codex. Windows whose reset has passed are shown as zero. |
| Claude Code | Plan windows recorded by the [Claude Code plugin](#claude-code-plugin) | Install the plugin. Updates only when you use Claude Code, on a Pro or Max plan. Windows whose reset has passed are shown as zero. |
| Antigravity | `GetUserStatus` in the app's local language server | None. Works only while Antigravity is open. |
| Cursor | `POST https://cursor.com/api/dashboard/get-current-period-usage` and `GET https://cursor.com/api/usage-summary` with the IDE session cookie, plus `GetUserPrepaidBilling` and `GetCreditGrantsBalance` via `POST https://api2.cursor.sh/aiserver.v1.DashboardService/<method>` with a bearer token | Sign in to the Cursor IDE (reads `state.vscdb`), or fall back to `cursor-agent` / `agent` login credentials. Shows included usage for the current period (weekly on plans like Premium) plus on-demand budget and purchased prepaid and active grant balances. |

Copilot shows an "Extra" window when the quota response includes an extra budget. The window uses dollars when GitHub's billing report provides the account's paid usage for the current month. Otherwise it uses the credits or requests reported by the quota source. The user-level billing reports cover usage billed to your personal account. See [GitHub's AI usage page](https://github.com/settings/billing/ai_usage) for the billing breakdown on individual usage-based plans.

Cursor shows "Extra" budget remaining, falling back to current-period spend limits with individual budgets preferred over pooled values. Unlimited on-demand usage shows dollars spent and "no limit", without a percentage. "Credits" shows available/funded dollars from purchased prepaid credit plus any active granted credit. This assumes prepaid and granted credit do not overlap; unverified on an account holding both. Exhausted purchases remain visible with zero available. Capped Extra budgets count toward the headline percentage and alerts. Credits use neutral colors and do not affect the headline or alerts. Each credit request fails independently and only drops its own contribution.

Antigravity shows the three model variants closest to their quota limits. Expand **more models** to see the rest. Each variant keeps its own quota reading and reset time. Open [AI credit activity](https://one.google.com/ai/activity) to check your Google One balance and credit history by product. To check whether Antigravity can use AI credits for overages, open **Settings → Models** in Antigravity.

## Privacy

Quota Pill has no server or telemetry. Its sources use the following local data and connections.

- GitHub requests go through `gh`, which handles its own login. Antigravity requests go to its language server on `127.0.0.1`. Codex and Claude Code usage is read from local files.
- The Cursor adapter reads the existing access token from the IDE's local state database or, as a fallback, from the CLI's saved login in the macOS Keychain or a local auth file. It copies the database and any available journal files to a temporary directory to avoid SQLite locks while Cursor is open. It removes that directory when the read finishes. The adapter sends a session cookie derived from the token only to Cursor's two usage endpoints on `cursor.com`, and the bearer token only to `GetUserPrepaidBilling` and `GetCreditGrantsBalance` on `api2.cursor.sh`. Credentials are sent only to these Cursor hosts; redirects are not followed. `QUOTA_PILL_DEBUG=1` writes supplemental Cursor request status and row outcomes to stderr without response values or credentials, and makes no extra requests.
- Alert state and other caches are kept in `~/Library/Caches/quota-pill/` (or `$XDG_CACHE_HOME/quota-pill/`). The Claude Code snapshot always stays in `~/Library/Caches/quota-pill/`, because Claude Code and the pill's LaunchAgent do not share environment variables.

## Troubleshooting

- **Claude Code shows "No Claude Code usage recorded yet".** Check that `claude plugin list` shows `quota-pill@quota-pill` as enabled (or that `CLAUDE_CODE_PLUGIN_DIRS` points to the plugin), then send a message in Claude Code. On an API key instead of a Pro or Max plan there are no plan windows to show. Organizations that allow only managed mods block the plugin.
- **"bun not found".** The pill looks for Bun in `~/.bun/bin`, Homebrew, `/usr/local/bin`, and Nix profiles. Install it in one of those places.
- **"Cannot locate the collector".** The app finds `src/cli.ts` by walking up from its executable. If you run a copy outside the checkout, set `QUOTA_PILL_ROOT` to the project root.
- **To see raw data**, run `bun start` in the checkout. It prints the same JSON the pill reads.

## Development

```sh
bun start           # JSON report without alerts (accepts --only <harness>)
bun run pill        # builds and runs the pill once in the foreground
bun test
bun run typecheck
swift test --package-path app   # pill tests; needs Xcode (Command Line Tools alone do not find Swift Testing)
```

`src/adapters/` contains one file per harness, and all adapters return the same shape (`HarnessReport` in `src/types.ts`). `src/cli.ts` combines everything into JSON and triggers alerts, while `src/alerts.ts` stores notification state in the cache folder.

The Claude Code plugin lives in `plugins/quota-pill/`, and the repository root is its marketplace. Its tests run with Claude Code's own test kit:

```sh
claude plugin validate .
cd plugins/quota-pill && claude plugin test
```

To try a change in a session without installing it, run `claude --plugin-dir plugins/quota-pill`.

The pill is a SwiftUI app in `app/`. It runs `bun src/cli.ts` every two minutes and when the Mac wakes. After changing Swift code, run `bun run install-pill` again to rebuild and restart it.

The locally generated LaunchAgent contains absolute paths to your checkout. Do not commit it, local caches, credentials, or build artifacts.

## Contributing

Issues and pull requests are welcome. Run `bun test` and `bun run typecheck` before opening a PR, and `claude plugin test` if you changed the plugin. CI also builds the pill on macOS 15 and macOS 26. A new harness is a new file in `src/adapters/` plus its tests in `test/`.

## Disclaimer

Quota Pill is an independent project and is not affiliated with or endorsed by GitHub, OpenAI, Anthropic, Google, or Cursor. Product names belong to their owners.

## License

[MIT](LICENSE)

# Concurro backoffice

Web frontend for [Concurro](https://github.com/concurro/concurro): GitHub sign-in, your own
provider credentials, a helicopter view of targets, issues and pull requests, task commands
and run diagnostics. The planned API surface is in Concurro's
[backoffice API proposal](https://github.com/concurro/concurro/blob/main/docs/proposals/backoffice-api.md).

It uses the Rust accounts service for sign-in, commands and credentials, and the Rust read API
for `/api/v2` views. The static web image is served at `https://<host>/concurro/`.
With `VITE_CONCURRO_DATA=mock` it runs on the original
in-browser fixtures instead, with no backend (commands and credential changes stay local; a reload
resets them).

Retry can grant 1–999 extra plan revisions when the allowance is exhausted. Leaving the field
empty posts an ordinary retry. A successful command response confirms that the comment was
posted; the task processes it asynchronously.

All data goes through `src/lib/api/` (`live.ts` or `mock.ts`, chosen in `mode.ts`); only the
styleguide reads fixtures directly. Links go through `taskHref`/`targetHref` or `withBase` (`src/lib/paths.ts`),
because the app is served under the `/concurro` base path.

## Issue loading

Issue pages fetch a lightweight summary before loading the selected phase, timeline and
live PR/CI data independently. Unvisited phases do not fetch report bodies. Returning to
an issue reuses cached content; entries older than ten seconds refresh in the background.
Commands and account changes clear the cache. Each failed section has its own retry.

## Live updates

The app shell keeps one `EventSource` open on `/api/v2/events` (`src/lib/api/events.ts`). Each
event names what changed; `src/lib/api/changes.ts` maps it to the cached reads it outdates:
a task's progress to the overview and that task's summary, a list change to the overview and
the target pages concerned, a runs change to those targets' runs, and a change of how current
Concurro's lists are to all three. A page marks the read it displays with `Resource.watch`,
through loading and error states. A displayed read is read again at once; a read in flight,
displayed or not, is followed by one more; any other is read again when next used. Missed events are not replayed, so every time the stream
opens, the first included, everything is outdated. The browser reconnects a dropped stream
itself; one the server refused is opened again after 5 seconds, doubling up to a minute.
Fixture mode has no stream: its commands apply the same change in the browser.

The summary retains current-plan identity and phase-presence metadata, so the stepper and
commands do not depend on historical bodies. Revision changes refresh the summary before
new phase data is displayed. CI and diff counts remain unavailable until their reads finish.
The read API and accounts service must be deployed together at the Phase 4 cutover.

## Run

```bash
npm install
npm run dev:mock   # fixtures, no backend
npm run dev        # set CONCURRO_API to a local edge-equivalent proxy
```

`npm run dev` keeps the pre-cutover `127.0.0.1:8788` proxy default; for live Phase 4
development, set `CONCURRO_API` to a local proxy that routes `/api/v2` to the read API
and `/api/*` and `/auth/*` to accounts. The production edge does this routing.
The app is served under `/concurro`; `CONCURRO_BASE=` serves it at the root.

`npm test` checks navigation-cache and live-update behavior. `npm run check` type-checks the project. `npm run build` produces the static build;
`npm run build:mock` builds the fixture version.

`npm run test:browser` rebuilds the production frontend and runs the Phase 4 B1–B5
Playwright suite. Set `CONCURRO_SERVICE_REPO` to the backend checkout under test;
the harness runs `cargo build --locked -p concurro-accounts` there before starting
the current binary. The suite also needs Rust/Cargo, Docker, PostgreSQL client
`pg_isready`, and a locally installed Playwright Chromium browser. It starts
disposable PostgreSQL and fake GitHub, task, vault and
read endpoints, then cleans them up. It performs no live GitHub or vault writes.

## Release

CI type-checks and builds the [image](Dockerfile) (the static build behind Caddy on port 8080) and
publishes it for every `main` commit as `ghcr.io/concurro/backoffice-web:<commit SHA>`. Deploy a
commit with `bash deploy/deploy.sh web FULL_COMMIT_SHA` from
[concurro](https://github.com/concurro/concurro/blob/main/gateway/README.md#releases).

## Screens

| Route | Screen |
| ---- | ---- |
| `/signin` | Sign-in |
| `/` | Overview |
| `/targets/[owner]/[repo]` | Target: issues, pull requests, Actions runs and current configuration |
| `/tasks/[owner]/[repo]/[issue]` | Task detail |
| `/issues/[owner]/[repo]/[issue]` | Provider consent before task enrollment |
| `/tasks/[owner]/[repo]/[issue]/turns/[turn]` | Run diagnostics |
| `/me/credentials` | My credentials |
| `/me/sponsorships` | My sponsorships |
| `/admin` | Operator |
| `/styleguide` | Tokens and components in both themes |

Good starting points: `example-org/ledger-core#412` has the fullest history (three plan
versions, two review rounds, 23 turns with every outcome); issue `/issues/example-org/ledger-core/501`
shows pre-enrollment provider consent; `example-org/ledger-core#398` waits for plan approval; `example-org/tidepool#94` was
merged before handoff. An unknown
issue number, e.g. `/tasks/example-org/ledger-core/1`, shows the error state.

`⌘K` opens the command palette, including loaded issues that have not become tasks. The user menu holds the theme toggle (light, dark, system).

The Runner tab loads the selected turn's real Actions run attempts and jobs from the
read API at `/api/v2` routes. Run details remain unavailable if that endpoint is absent. Historical
dispatches are distinguished from confirmed runner assignments. Missing run history, job
details, token counts and incomplete token totals display as unavailable; a successful turn
does not imply that its shared workflow job has ended. Token metering awaits the provider
sponsorship usage projection.

## Layout

Sidebar targets are grouped by owner with indented repository links. Long names wrap;
collapsed links retain their full `owner/repository` labels and tooltips.

| Path | Contents |
| ---- | ---- |
| `src/lib/styles/tokens.css` | Design tokens for both themes; the only place colors are defined |
| `src/lib/styles/base.css` | Reset, element defaults and tone utilities |
| `src/lib/types.ts` | Domain types |
| `src/lib/meta.ts` | Label, tone and icon for every status |
| `src/lib/api/` | Data access: the API client (`live.ts`), the fixture adapter (`mock.ts`) and session state |
| `src/lib/mock/` | Fixtures and `api.ts`, which serves them with an artificial delay |
| `src/lib/state/` | Mock store, theme, toasts and shell state |
| `src/lib/components/` | Shared components; `task/` holds the task detail panels |
| `src/routes/` | One folder per screen; `load` functions return promises or cached resources so skeletons show |

Built with SvelteKit 3 and Svelte 5 runes. SvelteKit 3 reads its configuration from
`vite.config.ts` and imports `src/lib` as `#lib/…` with file extensions.

The API can persist issue metadata and lightweight checkpoint summaries locally. When it returns
an older snapshot during a background refresh, the page shows its observation time and checks
for completion without hiding the saved content. Refresh failures remain visible with a retry
action; retries are followed to completion even while the previous failure is still displayed.
The warning timestamp identifies the last verified snapshot. Review times appear only when
recorded. Fixture mode and APIs without cache metadata retain their existing behavior.

Targets and their task details require write, maintain or admin permission on the upstream
repository and read visibility of the fork. Fork write permission is not required. The API enforces this for direct URLs as
well; command controls follow the returned writer permission.

The portal renders provider-specific consent, selected credentials, recorded charges and recovery receipts.
My credentials lists each provider's saved API keys and subscription tokens in priority order.
Entries are added, renamed, enabled, filtered by role or model profile, reordered with a handle
(drag it, or press the arrow keys while it has focus), given a new token and removed independently.
Contributed tasks use selected personal credentials without organization fallback. GitHub
sign-out reports local completion separately from remote access-token cleanup. Nonwriters
retain identity-bound self-withdrawal and their own consent view, not full target/task data.

The Funding panel sets each provider's payer with a three-part control: you (person), the
organization (building) and, when you hold consent, withdraw (✕). The person icon turns red,
with the reason on hover, when your own credentials cannot serve that provider. “You” posts
`funding` with `<provider> personal`; the organization uses `<provider> org`. Both require
upstream write permission. Withdrawal keeps the selected personal payer policy and pauses
without a matching credential; it never falls back to organization funding. Writers find
coverage, charged attempts and gateway evidence under Funding audit on the task or review;
your own charges and consent receipts are on My sponsorships.

Personal credentials are saved without provider validation or model selection. A task uses the
first enabled entry that matches its role and profile; a rejected token is reported during
execution, where the next matching entry is tried. Writes name the revision last read, so a
list changed elsewhere is reloaded instead of overwritten.


## Retained history

The live frontend reads task and index projections from `/api/v2`. Target pull-request
lists include retained PRs from before the controller cutover, with links to GitHub.
Retained issues and PRs use the shared tables, showing available state, labels, author,
branch, commit and update metadata. The Stage column uses the issue’s Concurro stage
label, as the Python list did; PRs use their task branch to find that issue. It remains
separate from GitHub open/closed/draft state. Final `gates` and `ready` stages are
labelled “Merge signoff”. Missing or conflicting stage labels do not imply readiness.
Review results are shown only when their projection is available.
Actions lists show the latest retained attempt per run, newest first. The task-history
index links to issue archives, PRs and runs. Issue lists do not imply pending consent
when no consent projection was supplied.

The target page loads current model assignments, profiles, mode, default branch and
allowlisted policy limits independently through `/api/v2/targets/{owner}/{repo}/configuration`.
It shows the source commit and distinguishes current settings from each task's pinned
configuration. A failed configuration read leaves task lists available and shows a retry.
Arbitrary raw config, MCP environment and credentials are not displayed.

The live Operator page reads `/api/v2/operator`: projection readiness/revision, buffered
received events, last event time, and stage/unfinished-turn counts for issues with current
writer access. Unknown terminal outcomes are shown separately from unfinished turns.
Loading counts remain unavailable until the baseline settles. This is a
snapshot; reload to update. Gateway/host health, deployment drift, leases and live request
queue telemetry remain unavailable. Operator actions run on the host. Fixture mode retains
its demonstration dashboard and simulated actions.

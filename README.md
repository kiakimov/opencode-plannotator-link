# opencode-plannotator-link

Open Plannotator review URLs inside the root session's OpenCode 2 embedded browser.

The plugin adds an **Open Plan** icon, **Copy URL**, and `/open-plan`. Multiple plans open a searchable selection menu.
It watches open session families, including descendants that are not displayed in their own tabs.

## Requirements

- OpenCode 2 Desktop, with its built-in Browser enabled.
- An existing Plannotator installation that publishes `Plannotator session ready:` synthetic notices.
- Node.js 24+ and npm for building and testing.

Verified API declarations: `@opencode/plugin@2.4.5` and `@opencode/client@2.4.5`.
Inspected host: OpenCode Desktop/server `2.4.6`.
Inspected Plannotator: `@plannotator/opencode@0.29.26`, including its line-edit adapter.

The GUI API is experimental. Recheck compatibility before upgrading OpenCode.

## Install

Add `"opencode-plannotator-link@latest"` to `plugins` in your global OpenCode `opencode.json(c)`.
Keep your existing Plannotator entry and other settings.

## Build and connect locally

```sh
npm ci
npm run build
npm run typecheck
npm test
```

Tests build `dist/gui-experimental.cjs` with the official `@opencode/plugin/gui/vite` preset.
The host provides the SDK and Solid at runtime. The package has no production npm dependencies.
`npm pack` rebuilds the bundle through `prepack`.

Add the **absolute path of this project** to the existing `plugins` array in your global
OpenCode `opencode.json(c)`. Preserve your other plugins and settings:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "@plannotator/opencode@latest",
    "/absolute/path/to/opencode-plannotator-link"
  ]
}
```

Do not duplicate your existing Plannotator entry. This plugin does not replace or configure Plannotator.
OpenCode watches configuration changes. `/reload` can force a reload.

For development:

```sh
npm run dev
```

The package exports only `./gui-experimental`. It needs no server plugin, RPC bridge, or Electron main entry.

## Publish

Before publishing locally, run `npm run typecheck` and `npm test`.
Then publish with `npm publish --access public --tag latest`.
Alternatively, `.github/workflows/publish.yml` supports manual dispatch on a matching `v<version>` tag.
It checks the lockfile, runs typecheck and tests, then publishes the built archive.
Configure an npm trusted publisher for owner `kiakimov`, repository `opencode-plannotator-link`,
and workflow `publish.yml` before using it. Explicitly enable **Allow npm publish** for that connection.
Trusted publishing requires npm 11.5.1 or later on the runner. No npm token is stored in the repository.
Do not run it for a version already published locally.

## Use

1. Submit a plan through Plannotator as usual.
2. Click **Open Plan** in the session header, or run `/open-plan`.
3. If several URLs exist, select one. The menu shows the notice time, source session names, and exact URL.
4. Approve or request changes in the original Plannotator page.

Opening from a descendant navigates to the root session and opens that session's Browser.
**Copy URL** uses the same selection logic and preserves the exact address.
If Browser is unavailable, copying still works. The plugin never opens an external browser automatically.

The picker lists every known plan, newest first, and updates while it is open.
Its labels start with local 24-hour time (`HH:mm`, without seconds). When the family spans several local calendar days,
every label includes the date too. Search does not change this date-display rule.
Older plans stay selectable, even if a newer plan exists.
Names come from the already-loaded OpenCode session metadata. Missing or blank titles fall back to IDs.
Identical picker titles include an ID qualifier so they remain distinguishable. Names never identify an opening target.
Rename events update picker labels without additional API reads.

## Historical plans

Selecting a completed plan opens its original Markdown in OpenCode's stock **Plan history** dialog.
It is read-only, with no approval, feedback, or agent-resume action. A stopped Plannotator server is not needed.
An active `submit_plan` still opens the exact live review URL in the root session's Browser.
Known pending inbox notices take that route immediately, without reading assistant history.
Delivery removes the pending marker; retained readiness alone does not classify an old review as live.

The plugin reads the selected source sessions through OpenCode's public message API.
It restores the submitted text, including line-range revisions, and matches the readiness notice to its submission.
Line numbering and backing-file reset behavior follow the inspected Plannotator line-edit adapter.
It does not choose by heading, guess an archive filename, restart old review servers, or add its own snapshot store.
Missing input history or ambiguous concurrent submissions produce an explicit opening error instead of another version.
History reads are on demand and stop after 15 seconds or when the plugin is cancelled.

The viewer shows the original submitted text, not restored review annotations or a fresh approval workflow.
**Copy URL** still copies the original address; an old address can lead to a stopped server.

## Readiness notifications

A new live notice or recovered pending review requests a standard **Plan ready for review** system notification.
It identifies the root session by name and omits the URL. No in-app readiness toast is shown.
Loading delivered history does not announce old plans.
Repeated events, promotion into history, and reconnects do not announce the same URL again within that plugin lifetime.

The official `Attention.notify` API requests the system notification while OpenCode is unfocused.
It follows **Settings > Notifications > Agent**, its sound settings, and operating-system permissions.
Clicking the system notification returns to the root session; its toolbar opens the plan.
A stable notification ID prevents duplicate system notifications across windows.

The root session also shows a stock **Plan ready** pill above its composer.
Click it to open the newest known ready plan directly in that root's Browser.
Its accessible title includes the exact URL. It does not add a chat message or send text to the model.
The pill disappears immediately when clicked, even if opening fails or is cancelled.
Another ready URL shows it again; opening older plans does not bring back dismissed indicators.
Dismissal is scoped to the server, root session, and URL, and survives reconnects within that plugin lifetime.
Dismissal is kept only in window memory, not across plugin reloads.
Descendant sessions do not show the pill. Reading delivered history alone does not show it either.
It follows the monitor's readiness state, not Plannotator's final approval state.

These are GUI and system notifications, not a chat message or a fabricated question/form.
No prompt, synthetic message, agent interruption, or approval is sent to create them.
Existing question, error, and agent-completion notifications remain unchanged.

## Why pending inbox matters

Plannotator publishes the URL before waiting for a review decision:

```text
session.synthetic({ resume: false, delivery: "steer", text, description })
→ session.inbox.enqueued
→ pending inbox
→ delivered synthetic message
```

The notice can remain pending while `submit_plan` runs. Reading only completed tools or transcript messages misses it.
This plugin subscribes before reading snapshots. It reads inbox first, then synthetic history, including pagination.
Live events received during a snapshot take precedence over older snapshot rows.

A read-only check on OpenCode `2.4.6` confirmed both conditions simultaneously:
the URL was readable through `/api/session/{id}/inbox`, and `submit_plan` still had status `running`.

After a GUI restart or server reconnect, the plugin rereads these public APIs.
There is no plugin-owned durable URL store and no direct database access.

Relevant upstream sources:

- [Official GUI SDK](https://opencode.ai/docs/build/plugins/gui/)
- [Official server API](https://opencode.ai/docs/build/api)
- [Plannotator's V2 notice publisher](https://github.com/backnotprop/plannotator/blob/0b1a976e1a724813fbb3b2fefa3d2e75fa1db11d/apps/opencode-plugin/v2-client.ts)
- [OpenCode 2.4.6 synthetic admission](https://github.com/anomalyco/opencode/blob/v2.4.6/packages/core/src/session/synthetic.ts)
- [OpenCode Browser contract](https://github.com/anomalyco/opencode/blob/v2.4.6/packages/plugin/src/gui/browser.ts)

## Guarantees and limits

- Only synthetic notices with the exact prefix are recognized. Ordinary messages are ignored.
- HTTP(S) addresses keep their original hostname, dynamic port, path, query, and fragment.
- URLs containing embedded credentials are refused, matching the Browser contract.
- Plans are grouped by server and root session. Repeated notices merge their source sessions.
  Reused or fixed URLs still collapse into one row per root, so not every review at that URL has a separate picker entry.
- Double clicks and overlapping actions are suppressed.
- **Repeated intentional opening can create another Browser tab**, including after a GUI restart.
  The official contract cannot find or focus an existing HTTP tab by URL.
- Discovery and recovery do not open pages automatically.
- Historical entries remain selectable and use read-only text recovery instead of the stopped server.
- Browser owns page-loading errors. `Browser.open` provides no loading result to this plugin.
- Missing plans and discovery errors show no toolbar controls, readiness pill, or error toast.
  `/open-plan` is unavailable without known plans. Discovery failures do not remove stored history.
  A server's controls return after its next successful refresh, including after reconnect.
  A retry keeps the error state until it succeeds, so cached controls do not briefly reappear.
- Family snapshots are sequential and restart when new descendants appear.
  Large or rapidly growing families may refresh slowly.
- Remote URLs are used exactly as announced. The plugin does not create proxies, tunnels, or port forwarding.
- The embedded Browser is not available in Web/TUI. No custom iframe or fallback browser is provided.

Monitoring exposes only API reads. Opening uses GUI navigation and the official
`Browser` contract from `@opencode/plugin/gui/browser`; copying uses the host clipboard.
The plugin does not call prompt, synthetic, command, interrupt, agent-switching, or inbox-mutation APIs.
It never changes Plannotator's approval, feedback, delivery, or agent handoff workflow.
Plannotator may still open its own external browser according to its existing configuration.

## Verification

```sh
npm run typecheck
npm test
npm audit --omit=dev
npm pack --dry-run
```

Tests cover exact URL parsing, session ancestry, pagination, pending recovery, event/snapshot races,
server isolation, deletion, cleanup, selection, clipboard failures, and double-click protection.
The bundled GUI is also exercised against official SDK tokens and Solid reactivity with a simulated host.
That harness does not replace an interactive Desktop approval/restart test.
It covers compact headers, reconnects, replacement server data, Browser timeout, cancellation, and disposal.
The event fixture performs the host's automatic Solid-owner cleanup, so session rerenders must not remove live monitoring.
It also checks live picker updates, system notification deduplication, and exact pill targets across servers.
Pill tests cover immediate one-shot dismissal, failed opening, reconnects, and new-plan reappearance.
Date-label tests cover local midnight, UTC midnight, and year changes.
Session-name tests cover missing and duplicate titles, live renames, and a rename racing an older snapshot.

The pinned development SDK has transitive `npm audit` advisories.
Those packages are not shipped in the GUI bundle or installed as this plugin's production dependencies.
Do not apply SDK upgrades or dependency overrides without rechecking the host contracts.

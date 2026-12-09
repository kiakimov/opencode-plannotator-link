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
Inspected Plannotator: `@plannotator/opencode@0.29.25`.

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

## Readiness notifications

A new live notice or recovered pending review shows a persistent, non-modal **Plan ready for review** toast.
The toast and system notification identify the root session by name; picker rows name their source sessions.
It does not dim the screen, steal focus, or block the rest of the app.
Its **Open Plan** action opens that specific URL, even if another plan arrives or you switch sessions or servers.
The toast shows its URL so the host keeps different reviews separate. System notification text omits the URL.
If two toast messages would otherwise coincide, an ID qualifier keeps their session targets separate, including after a rename.
Dismiss it manually or use its action. Loading delivered history does not announce old plans.
Repeated events, promotion into history, and reconnects do not announce the same URL again within that plugin lifetime.

The official `Attention.notify` API also requests the standard system notification while OpenCode is unfocused.
It follows **Settings > Notifications > Agent**, its sound settings, and operating-system permissions.
Clicking the system notification returns to the root session; its toolbar opens the plan.
A stable notification ID prevents duplicate system notifications across windows.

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
- Double clicks and overlapping actions are suppressed.
- **Repeated intentional opening can create another Browser tab**, including after a GUI restart.
  The official contract cannot find or focus an existing HTTP tab by URL.
- Discovery and recovery do not open pages automatically.
- Historical URLs stay selectable. A completed review's server may already have stopped.
- Browser owns page-loading errors. `Browser.open` provides no loading result to this plugin.
- A temporarily unavailable server produces an error and a **Retry plans** action.
- One unreadable session does not disable healthy families on that server.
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
It also checks live picker updates, non-modal readiness, notification deduplication, and exact toast targets across servers.
Date-label tests cover local midnight, UTC midnight, and year changes.
Session-name tests cover missing and duplicate titles, live renames, and a rename racing an older snapshot.

The pinned development SDK has transitive `npm audit` advisories.
Those packages are not shipped in the GUI bundle or installed as this plugin's production dependencies.
Do not apply SDK upgrades or dependency overrides without rechecking the host contracts.

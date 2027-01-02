---
title: 'Building Apps'
description: 'Agent guide for building apps with @justfiles/app.'
---

# Building Apps

Use this guide when creating or changing an app. The framework is in `packages/app`; apps run in
Frieren and Just Computer for Mac. The best examples are:

- `packages/create-app/templates` — vanilla and React starter apps
- `apps/pixel` — rich public action surface
- `apps/crossword` — AI procedure committing one atomic result
- `apps/files` — recursive file watching and command coalescing

This is the app-author API. Do not use kernel, sandbox, transport, app-store, or host internals from an
app.

## The model

An app has one durable state machine and two consumers:

- The GUI renders state and calls typed actions.
- The agent reads the same JSON state and receives the public actions as tools.
- The kernel validates actions, serializes transitions, persists state, runs capabilities, and pushes
  new state to the GUI.

Put shared semantics in `app.ts`. Put rendering and transient interaction in the GUI.

| Requirement | Implement it with |
| --- | --- |
| Synchronous state change callable by GUI and agent | `t.on` |
| Async or multi-step operation | procedure |
| Capability result that must update state | `t.cmd(...).to(...)` + `t.fromResult` |
| Ongoing external events | `subscriptions` + `t.fromEvent` |
| Internal atomic commit from a procedure | `t.commit` |
| Visual or transient interaction | GUI-local state |
| Host service such as files, AI, or notifications | declared capability |

Reducer state is the contract between user, GUI, and agent. Keep it small, semantic, JSON-safe, and
backward-compatible.

## Choose an authoring environment

### Normal app package

Create new apps from the repository template:

```sh
node packages/create-app/index.js apps/<name>
node packages/create-app/index.js apps/<name> --template react
```

The default `vanilla` template uses `defineGUI`. Pass `--template react` for a `.tsx` GUI built with
`defineReactGUI`. Read the generated files, then use existing apps for the nearest advanced pattern.
A normal package has no dependency allowlist: add npm or workspace dependencies with `pnpm`. Reducer
dependencies must work in a headless worker and GUI dependencies in a browser. Vite bundles them into
the app artifact. By default, GUI packages are bundled into `gui.js`.

```text
apps/foo/
	src/app.ts
	src/gui.ts
	vite.config.ts
	package.json
	tsconfig.json
	public/icon.png
```

The standard build is configured with `kernelHost`:

```ts
import { kernelHost } from '@justfiles/app/vite'
import { defineConfig } from 'vite'

export default defineConfig(({ mode }) => ({
	plugins: [
		...(mode === 'test'
			? []
			: [
					kernelHost({
						id: 'alice.foo',
						name: 'Foo',
						description: 'Does one useful thing.',
						icon: 'icon.png',
						app: 'src/app.ts',
						gui: 'src/gui.ts'
					})
				])
	]
}))
```

A React GUI adds `react()` from `@vitejs/plugin-react`, `resolve: { dedupe: ['react',
'react-dom'] }`, and a `.tsx` `gui` entry — see
[`apps/draw`](../apps/draw).

To load a browser dependency from esm.sh instead, declare each bare import in `kernelHost`:

```ts
kernelHost({
	// ...
	imports: {
		react: 'https://esm.sh/react@19.2.8',
		'react/jsx-runtime': 'https://esm.sh/react@19.2.8/jsx-runtime',
		'react-dom/client':
			'https://esm.sh/react-dom@19.2.8/client?deps=react@19.2.8'
	}
})
```

The production build leaves those packages out of `gui.js` and writes their URLs into its ESM
imports. Local development loads the same bundled GUI and mapped URLs. Each URL must use an
exact version on `https://esm.sh`, and each imported subpath needs its own entry. A mapped app needs
network access the first time the browser loads those modules.

`kernelHost({ id, name, app, gui, description?, version?, icon?, include?, imports? })` runs a local
development host and builds `dist/manifest.json`, `app.js`, and `gui.js`. `version` defaults to
`package.json#version`. `include` is only for extra bundle files needed by a host; prefer a
self-contained `gui.js`.

For local text AI, add `devAi()` next to `kernelHost()`:

```ts
import { devAi, kernelHost } from '@justfiles/app/vite'

plugins: [kernelHost({ /* ... */ }), devAi()]
```

It tries `pi`, Claude Code, Codex, Ollama, and LM Studio in that order. You can pass `pi-cli`,
`claude-cli`, `codex-cli`, an OpenAI-compatible base URL, or a `GenerateText` function. The Codex
backend runs the full agent and can use about 9,400 tokens for a short request.

The host imports `gui.js` as one blob module. Avoid emitted chunks and undeclared URL-loaded assets:
inline dynamic imports and import small assets. The icon is the supported separate launcher asset.

### Install storage is a host concern

Apps do not select their storage shape. A store with an immutable download source adds `baseUrl` to
the canonical installed manifest. The Volume then keeps the manifest and reducer, while the host
mounts the GUI, icon, and other files through `FetchAsset` and checks their pinned hashes. Frieren uses
its service-worker cache. Just Computer uses the Bun daemon cache under `/private/cache/apps`.

A local bundle has no `baseUrl`, so the Volume keeps every file. This is the required shape for App
Code installs and ZIP imports because no server can restore their missing files. Do not add or trust a
bundle-authored `baseUrl`; the host store owns that fact.

### App Code draft

An App Code project lives in Code's private volume:

```text
/projects/<slug>/
	project.json
	src/app.ts
	src/gui.ts or src/gui.tsx
	icon
```

`project.json` supports platform imports and pinned browser packages. This React project shows all
package fields:

```json
{
	"id": "alice.counter",
	"name": "Counter",
	"version": "0.1.0",
	"app": "src/app.ts",
	"gui": "src/gui.tsx",
	"compiler": {
		"jsx": "react-jsx"
	},
	"imports": {
		"react": "https://esm.sh/react@19.1.1",
		"react/jsx-runtime": "https://esm.sh/react@19.1.1/jsx-runtime",
		"react-dom/client": "https://esm.sh/react-dom@19.1.1/client?bundle&deps=react@19.1.1"
	}
}
```

App Code is not an npm environment. It has no `node_modules`, `package.json` scripts, or Vite plug-ins.
Code bundles the SDK used to compile drafts. Older installations can build existing drafts with
their own modules. Update Code before importing a module introduced in a later version.
The current SDK supplies these bare imports.

```text
@justfiles/app
@justfiles/app/browser
@justfiles/app/react
@justfiles/app/view
@justfiles/app/capabilities/volume
@justfiles/app/capabilities/notify
@justfiles/app/capabilities/email
@justfiles/app/capabilities/calendar
@justfiles/app/capabilities/ai
@justfiles/app/capabilities/reader
@justfiles/app/capabilities/devkit
valibot
```

For other browser packages, follow these rules:

- Use a bare import name as each `imports` key.
- Use an `https://esm.sh` URL as each value.
- Put an exact version such as `19.1.1` in the URL. Do not use `latest`, a range, or an unversioned URL.
- Declare each imported subpath. React JSX needs `react/jsx-runtime`, and React DOM needs
  `react-dom/client`.
- Do not replace a platform import such as `@justfiles/app` or `valibot`.
- Use browser ESM packages that esm.sh can bundle. Devkit rejects Node imports. It does not support
  CommonJS-only packages, native modules, server packages, or post-install scripts.
- A package can compile without declarations, but `typecheck` reports that its declarations are
  missing.

Devkit writes `devkit-lock.json` beside `project.json`. Do not edit this file. The lock records the
final URLs and content hashes. Frieren caches the locked files. A warm project can compile, type-check,
run, install, and pack without a network connection. Devkit reports an error if a locked response or a
cache entry changes.

The React project above can use this reducer:

```ts
// src/app.ts
import { defineApp } from '@justfiles/app'
import * as v from 'valibot'

export const app = defineApp({
	init: { count: 0 },
	update: (t) => ({
		increment: t.on(v.object({}), (state) => ({ ...state, count: state.count + 1 }))
	})
})

export type CounterApp = typeof app
```

Its GUI uses the declared React packages. Devkit puts their code in `gui.js`:

```tsx
// src/gui.tsx
import { defineReactGUI } from '@justfiles/app/react'
import type { app } from './app'

export const gui = defineReactGUI<typeof app>(({ state, client }) => (
	<button type="button" onClick={() => void client.increment({})}>
		Count: {state?.count ?? 0}
	</button>
))
```

For a framework-free project, omit `compiler` and `imports`. Use plain DOM code through `defineGUI`,
and keep the GUI entry as a `.ts` file.

Relative imports within the project work, including explicit CSS imports. The compiler folds CSS into
`gui.js`. `image` is a platform capability but is not currently in the App Code draft sysroot.

When driving Code as an agent:

1. Open or create the project.
2. Read and write its source files. Make the complete change before compiling.
3. Run `typecheck`; fix every error.
4. Run `compile` or `run`; fix every build diagnostic. Use `run({ reset: true })` only when a clean
   reducer state is required.
5. Install or pack only after the final checks pass.

`compile` strips TypeScript types and therefore does not replace `typecheck`.

### Develop an app in Frieren

In any app repository that uses `kernelHost`, run the watch build. It also starts the local app store:

```sh
pnpm build --watch
```

Then start Frieren from the justfiles repository:

```sh
VITE_FRIEREN_DEV_APP_STORE=http://localhost:4173/store.json pnpm dev
```

The watch build uses the same store, manifest, and `baseUrl` model as JustApps. Frieren checks the
local store each second. When the app hash changes, Frieren installs the new build and reloads the
open app. The app repository still controls which `@justfiles/app` version it builds against.

## State machine API

Schemas use the [Standard Schema](https://standardschema.dev/) interface. Apps normally use Valibot.
`app.ts` is a headless worker module: do not access the DOM or `window`, perform top-level I/O, or
depend on Node APIs.

```ts
import { defineApp } from '@justfiles/app'
import * as v from 'valibot'

export const app = defineApp({
	init: { count: 0 },
	capabilities: {},
	update: (t) => ({
		increment: t.on(
			v.object({ amount: v.number() }),
			(state, { amount }) => ({ ...state, count: state.count + amount }),
			{
				description: 'Increase the counter.',
				examples: [{ params: { amount: 1 } }]
			}
		)
	}),
	subscriptions: (_state, _sub) => [],
	procedures: (_p) => ({})
})

export type CounterApp = typeof app
```

`update`, `subscriptions`, `capabilities`, and `procedures` are optional. Always export the app type for
the GUI and other typed clients.

### Edge builders

Every transition is synchronous and pure:

```ts
(state, params) => nextState
(state, params) => [nextState, command]
```

It may throw to reject an invalid state-dependent operation. It must not call capabilities, access the
DOM, or be `async`.

| API | Input | Visibility | Purpose |
| --- | --- | --- | --- |
| `t.on(schema, transition, meta?)` | schema output | GUI client and agent | Public state transition |
| `t.commit(schema, transition)` | schema output | Internal | Procedure commits computed data |
| `t.fromResult(cap, method, transition)` | `Result<T>` | Internal | Fold a command result into state |
| `t.fromEvent(cap, method, transition)` | stream event | Internal | Fold a subscription event into state |
| `t.cmd(cap, method, ...args).to(edge)` | capability args | Returned by a transition | Request one capability call |

`meta` is `{ description?, examples? }`. Public actions are the agent's UI, so give every agent-useful
`t.on` a precise imperative description, a tight schema, and realistic examples.

Capability results are:

```ts
type Result<T> =
	| { ok: true; value: T }
	| { ok: false; error: { message: string } }
```

Use `.coalesce()` before `.to(...)` for an idempotent query that may be requested in bursts:

```ts
t.cmd('volume', 'scan', { path: '/', recursive: true })
	.coalesce()
	.to('filesLoaded')
```

While an identical command is running, the kernel collapses further requests into at most one trailing
rerun. Never coalesce writes or other accumulating operations.

### Reuse a transition

Use a `Part<State, Message, Effect, Output>` for a rule that can run inside a larger transition
or independently in a window. For example, a shared pin and a private expansion can use the same
toggle. Define it in a headless module.

```ts
import { createLocal, defineApp, type Part, toEdge } from '@justfiles/app'
import * as v from 'valibot'

const toggle: Part<boolean, 'toggle'> = {
	init: false,
	update: (state) => ({ state: !state })
}

export const app = defineApp({
	init: { pinned: toggle.init },
	update: (t) => ({
		togglePin: t.on(v.object({}), (state) => {
			const pin = toggle.update(state.pinned, 'toggle')
			return toEdge({ state: { ...state, pinned: pin.state } })
		})
	})
})

// Call once per mount in the GUI.
export const createExpansion = () => createLocal(toggle)
```

Every part returns `{ state, effect?, output? }`. Use `toEdge(step)` at a root transition to
return the SDK pair, including for an array state with no command. The legacy transition API
interprets any array as a pair. Keep all updates pure because a guarded commit may retry.

Use `lift(childStep, { state, effect, output })` when a parent translates a child's work or
handles its output. Supply the mappings the child declares. The state mapping installs the child.
The output handler receives that parent step and the output. Return the finished step, preserving
or combining any mapped effect. A root must consume all outputs. A confirmation can report
approval while its parent supplies the target and requests deletion.

For collections, create and remove children explicitly. Keep identity across filtering and sorting.
Check that the target still exists before stepping it. Include a generation or request ID in
replaceable work and reject stale replies, including after key reuse. Keep kernel command and
subscription targets static. A procedure can carry a request ID through to a commit.

### Procedures

A procedure is the async imperative facade shared by GUI and agent:

```ts
procedures: (p) => ({
	generate: p.procedure({
		description: 'Generate and commit a document.',
		audience: 'both',
		schema: v.object({ prompt: v.string() }),
		async run({ prompt }, app) {
			const { text } = await app.cap.ai.generateText({ prompt })
			const { seq } = await app.dispatch({
				type: 'generated',
				params: { text }
			})
			return app.settled(seq)
		}
	})
})
```

`p.procedure({ schema, run, description?, audience? })` validates params before `run`.
`audience` defaults to `'both'`. Use `'gui'` or `'agent'` to limit a procedure to one caller.
The typed GUI client and agent discovery reflect that choice. The kernel checks the advertised
name and audience on every public call. Hosts set the caller identity. Private commits and
`__cmd/` and `__sub/` replies stay internal. Keep capability grants and schema validation in place.

Existing SDK bundles already declare their actions. Handwritten bundles on the standard hosts
must supply an action table. An empty table exposes no actions. A custom sandbox that omits the
optional metadata method retains legacy dispatch for ordinary names and cannot enforce audiences.

The `app` handle provides every procedure-side API:

| API | Meaning |
| --- | --- |
| `app.state` | State snapshot supplied when the procedure starts |
| `app.cap.<name>.<method>(...args)` | Call a declared capability and return its value |
| `app.dispatch({ type, params })` | Dispatch an edge; returns `{ seq }` |
| `app.settled(seq, { timeout? })` | Wait for that commit, queued work, and commands to become idle |

Prefer: perform async work, compute a complete result, dispatch one `t.commit`, then return
`app.settled(seq)`. This avoids partially committed workflows.

### Subscriptions

Subscriptions are a pure function of state. The kernel diffs the returned descriptors after every
commit, starts new streams, stops removed streams, and recreates them after restart.

```ts
subscriptions: (state, sub) =>
	state.openPath
		? [sub.capability('volume', 'watch', { path: state.openPath }).to('fileChanged')]
		: [],
update: (t) => ({
	fileChanged: t.fromEvent('volume', 'watch', (state) => ({
		...state,
		revision: state.revision + 1
	}))
})
```

Store a small semantic signal such as `revision`; re-read large external data through a procedure.

Use `.coalesce()` before `.to(...)` when an event is a WAKE — it says "something changed, re-read"
and carries no detail of its own, so an event that has not been reduced yet is fully superseded by a
newer one:

```ts
sub.capability('volume', 'watch', { path: '/', recursive: true }).coalesce().to('treeChanged')
```

While a dispatch for that stream is outstanding, the kernel folds further events into at most one
trailing dispatch carrying the newest payload. Without it, a bulk operation (importing a vault,
deleting a heavy folder) queues one dispatch per file on your app's queue — each one a full reduce,
and a committing edge a full state write — which delays everything else chained on it, including the
host mounting your window. Never coalesce a stream whose events each carry information; dropping one
there loses data.

### Persistence and compatibility

The entire reducer state is JSON-written to `/state/<app-id>.json` after every commit. On later boots,
persisted state is loaded verbatim. `init` is only the first-run state; it is not merged into old state.

Therefore:

- Use JSON values only. Keep bytes, blobs, DOM objects, class instances, and `bigint` out of state.
- Treat newly added fields as optional or normalize old shapes at every entry point.
- Put documents and large payloads in `volume`; keep paths, selection, status, and revision in state.
- Keep pointer movement, drag state, scroll, hover, draft keystrokes, and render caches in the GUI.
- Dispatch one semantic event, not every pointer move or keystroke.

Uninstalling an app removes its reducer state and private `/data/<app-id>` volume. Reinstalling over an
existing app preserves state.

## GUI API

### The GUI entry

Every GUI entry exports `gui` from `defineGUI`. The SDK builds the typed client from the host's
transport and bridges state pushes into your `update`; you own the rendering.

```ts
import { defineGUI } from '@justfiles/app/browser'
import type { FooApp } from './app'

export const gui = defineGUI<FooApp>({
	mount(element, state, { client }) {
		const button = document.createElement('button')
		button.type = 'button'
		button.onclick = () => void client.increment({ amount: 1 })
		element.append(button)

		const render = (next: { count: number } | null) => {
			button.textContent = String(next?.count ?? 0)
		}
		render(state)
		return { update: render, unmount: () => button.remove() }
	}
})
```

`state` is nullable — the host may mount before the kernel has persisted state for this app, so fall
back to the reducer's `init`. State returns through host pushes; usually fire an action with `void`
and render the pushed state rather than depending on its immediate return.

### Private window state

Call `createLocal(part, run)` once per mount. Omit `run` for a part without effects.
Read `local.state` for the first render and use `local.subscribe(render)` for changes.
Send user input and the initial and subsequent app snapshots through `local.send(message)`
when local rules depend on them. An unrelated push should preserve an unsent draft.

The runner publishes the next state before calling `run(effect, send)`. A synchronous reply
queues behind the current message. For an asynchronous action, send both completion and failure
as typed input. The interpreter owns promise rejection handling and cancellation. Release
resources and call `local.dispose()` when the mount ends. Late replies are then ignored.
A local message has no public action or stored state unless the interpreter calls the app client.

### A React GUI

The platform ships no UI framework, so React is an ordinary dependency of your package. Add React,
React DOM, and `@vitejs/plugin-react` to your own package, then export a GUI with `defineReactGUI`:

```tsx
import { defineReactGUI, type GUIProps } from '@justfiles/app/react'
import type { app } from './app'
import './gui.css'

function Foo({ state, client }: GUIProps<typeof app>) {
	return (
		<button type="button" onClick={() => void client.increment({ amount: 1 })}>
			{state?.count ?? 0}
		</button>
	)
}

export const gui = defineReactGUI<typeof app>(Foo)
```

React, React DOM, and the JSX runtimes are bundled into `gui.js`. A normal package may use
third-party React libraries, but the whole GUI graph must collapse to ONE React — two copies in one
bundle means the renderer sets the hook dispatcher on an instance your components never read, and the
GUI dies on its first `useState`. Set `resolve: { dedupe: ['react', 'react-dom'] }` in your own Vite
config (every in-repo React app does); a dependency pinning its own React major is the case to watch.
If a dependency emits chunks, set `build.rollupOptions.output.codeSplitting` to `false` to keep the
resulting `gui.js` single-file.

`defineReactGUI` supplies nullable reducer `state` and the typed `client` as component props. It owns
the root lifecycle and does not add `StrictMode`. Use `defineGUI` directly for plain DOM, another UI
framework, or a custom rendering lifecycle.

`injectStyle(css, key?)` from `@justfiles/app/browser` injects CSS once. A normal CSS side-effect import
is preferred; both package and draft builds fold it into `gui.js`.

The host styles bare command buttons. Use `data-primary`, `data-danger`, `data-ghost`, and
`data-size="sm"` for the shared variants. Use `class="ds-button"` when a link or a button with a
layout class should keep the same appearance. Give choice tiles and other specialized controls their
own class so they do not inherit the keycap press motion.

`Client<A>`, `createClient<A>(transport)`, and `Transport` are exported from `@justfiles/app` for
low-level adapters. Regular GUIs should use the client supplied by `defineGUI`.

Development, Frieren, and Mac run the built GUI in the same opaque-origin iframe. This protects
the host DOM, credentials, and storage. The frame CSP blocks normal fetch and subresource paths, but
not all browser network egress. CSP `connect-src` does not control WebRTC. Treat all state and
capability results sent to the GUI as disclosed to the publisher. For portable apps, do not use
`fetch`, cookies, host DOM access, or ambient credentials. Use declared capabilities; use `data:` or
`blob:` URLs for generated media. A nested `sandbox="allow-scripts"` iframe with `srcdoc` can
render generated blob modules under the inherited CSP; it must receive no app client. Validate
messages from that document by source and shape.

A successful dev GUI rebuild replaces its frame using current reducer state. GUI-local state may
reset. A failed build shows a host error while retaining the working GUI; storage writes do not
trigger rebuilds. The headless runtimes remain different: Vite/Node in development, browser Workers
in Frieren, and Bun Workers on Mac. Verify host capabilities and native shortcuts/downloads around
releases.

### Portable controls

Describe a screen with `@justfiles/app/view` in a headless function. Split out a region
when it has a separate lifetime, such as a context menu mounted by a file tree.
Start with stacks, text, buttons and fields. Rows, toolbars and cards are
functions that combine those controls. Compose styles by spreading typed props. For example,
this editor accepts Return to submit and Shift-Return for a new line.

```ts
import { button, field, stack, type ViewNode } from '@justfiles/app/view'

type Edit = { type: 'draft'; value: string } | { type: 'submit' }

export function editor(draft: string): ViewNode<Edit> {
	const submit = { type: 'submit' } as const
	const spacing = { gap: 'medium' } as const
	return stack(
		{ ...spacing, axis: 'row' },
		field({
			key: 'draft', label: 'New note', multiline: true, grow: true,
			change: { type: 'draft', value: draft }, submit
		}),
		button({ kind: 'primary', disabled: !draft.trim(), press: submit }, 'Save')
	)
}
```

Render this region inside the React shell with `<View node={editor(draft)} send={send} />`
from `@justfiles/app/react`. An edit replaces the change message's `value` with the current
text. Update the local draft synchronously so the caret stays in place. Reject empty submissions
in the transition too, since Return can send the same message as the button. An app action can
travel as an `Action<typeof app>` descriptor with `type` and `params`. The receiving handler
decides when to call the typed client. Keep messages JSON-safe and functions outside the tree.

Use stable keys for repeated data. A row wraps when space runs out. The shell can place
regions side by side or show one at a time based on available width. Keep the local state
owner above that choice so a resize cannot reset drafts. The shell owns focus, scrolling,
clipboard access and specialized surfaces such as a document viewer. The tree travels inside
the normal GUI bundle and needs no new host entry.

#### Two working examples

[Dictionary](../apps/dictionary/src/view.ts) describes an entire window with ordinary
controls. Its [window Part](../apps/dictionary/src/window.ts) keeps the draft and
pending lookup private. The [host](../apps/dictionary/src/gui.ts) calls the client
and restores focus after the field becomes enabled.

[Read](../apps/read/src/view.ts) describes the list, reader, failure notices and
confirmation together. The [host](../apps/read/src/gui.tsx) passes the current time
and document status into the view. It owns the Markdown and PDF resources. The
[tests](../apps/read/src/view.test.ts) find controls in the tree, send their actual
messages and inspect the resulting screen and client calls.

#### Values, keys and labels

A field sends its change message with a new string value. Use the same convention for
`color` (a hex color) and `choice` (the selected string from an array of value and label
pairs). A `toggle` sends a boolean. Supply `label` for assistive technology and set
`showLabel` to display the label too. Use `pressed` on a button for a selected tool.
A button with an absolute HTTP or HTTPS `href` follows the link in a standalone browser.
Inside an app frame it sends its press message to the host instead. Other URLs and
disabled links have no navigation target.

Give nodes a semantic `name` when the host needs to style or find them. For example,
each gallery tile can have the name `project` and a different project slug as its `key`.
The renderer exposes these as `data-name` and `data-key`. Scope DOM lookups to the
corresponding mount and region. In headless tests, `find(tree, { name, key })` returns
the first match or null. Use a unique `anchor` when another control needs to reference
the node via `controls` or `describedBy`.

Use a field's `focus`, `blur` and `submit` for editing decisions. The optional `keys`
map on a field or stack binds Escape, ArrowUp, ArrowDown or Delete to a message.
It consumes the innermost matching unmodified key and skips composition. Only Escape
passes from an editor to the enclosing stack. Leave platform shortcuts and pointer
capture in the host. Route equivalent actions to the same messages.

#### Platform surfaces

For an editor, canvas or thumbnail, put `surface({ name: 'thumbnail', id: path })`
at its position in the tree. Pass a `surface` function to `View`. It receives the leaf
and returns the platform element using resources held by the host. A thumbnail inside
a button must be non-interactive. A missing implementation throws. Return null to
represent a deliberately empty surface.

An ID defaults to being the surface's React key. Use a stable explicit key when the
same editor must survive switching documents. Keep its ancestors and position stable
too. Resize or hide adjacent panes without replacing the editor. Keep file bytes,
callbacks and DOM objects outside the tree. A surface should own only the behavior
that needs its platform. Its toolbar, prompts and menu actions still use portable views.

## Capabilities

Settings is host UI shared by Frieren and mac through `@justfiles/ui/Settings`. Account
administration, personalization, usage and appearance are direct host services; apps cannot
declare a settings or accounts administration capability.

Declare every capability before using it:

```ts
import { ai } from '@justfiles/app/capabilities/ai'
import { volume } from '@justfiles/app/capabilities/volume'

capabilities: {
	volume: volume({ scopes: [] }),
	ai: ai({ scopes: [] })
}
```

The object key is the app-local name used under `app.cap` and passed to `t.cmd`, `t.fromResult`,
and `sub.capability`. The factory records the platform capability id and requested
scopes; the host decides whether the app is allowed to use it.

Use `t.cmd` when the result belongs in state. Use `app.cap` in a procedure when the result belongs
to that caller or is one step in a workflow.

Only declared capabilities appear under `app.cap`. Method arguments and results are typed from the
contract; every call returns a promise. Local aliases work: declaring
`files: volume({ scopes: ['app'] })` exposes `app.cap.files.readFile('/note.txt')`. Streams such as
`volume.watch` use `subscriptions`, not `app.cap`. The SDK forwards calls through the kernel, which
checks the app's declared scopes.

The method name `then` is reserved under `app.cap`, even if a capability contract declares it.
This prevents JavaScript from treating a service as a promise when it is awaited or returned.

Capability failures use:

```text
CAPABILITY_UNAVAILABLE
CAPABILITY_INVALID_INPUT
CAPABILITY_DENIED
CAPABILITY_FAILED
CAPABILITY_OFFLINE
```

Availability differs by host and user configuration:

| Capability | Import/factory | Frieren | Just Computer for Mac | App Code import |
| --- | --- | --- | --- | --- |
| Files | `capabilities/volume`: `volume` | Yes | Yes | Yes |
| Text AI | `capabilities/ai`: `ai` | Yes | Just Computer when signed in; local account otherwise | Yes |
| Web page reading | `capabilities/reader`: `reader` | Yes | No | Yes |
| Image generation | `capabilities/image`: `image` | Provider-dependent | No | No |
| Email | `capabilities/email`: `email` | Account-dependent | Account-dependent | Yes |
| Calendar | `capabilities/calendar`: `calendar` | Account-dependent | Account-dependent | Yes |
| Notifications | `capabilities/notify`: `notify` | Yes | Yes | Yes |
| App compiler/installer | `capabilities/devkit`: `devkit` | First-party Code only | Yes | Yes; Frieren denies authored apps at runtime |

The standalone Vite development host always implements `volume`. It implements `ai` when the app
declares it and `vite.config.ts` includes `devAi()`. It also implements `devkit` when the app declares
it and ships its sysroot through `include`. This gives App Code native esbuild, TypeScript checking,
a Node worker for generated reducers, and a local URL preview. Test other capabilities inside Frieren
or Just Computer for Mac, or unit-test the pure logic behind them.

### `volume`

All paths are absolute inside the granted view. Scopes:

- `[]`, `['app']`, or other non-path scopes: private `/data/<app-id>`, exposed to the app as `/`
- `['/prefix']`: shared user volume chrooted at that absolute prefix; `/system` is forbidden
- `['system']`: entire user volume; host-allowlisted first-party Files app only

Data methods:

```ts
stat(path): Promise<Stat>
lstat(path): Promise<Stat>
exists(path): Promise<boolean>

getXattr(path, name): Promise<Uint8Array | null>
setXattr(path, name, value: Uint8Array): Promise<void>
listXattr(path): Promise<string[]>
removeXattr(path, name): Promise<void>

readFile(path): Promise<Uint8Array>
writeFile(path, data: Uint8Array): Promise<void>
appendFile(path, data: Uint8Array): Promise<void>

mkdir(path, opts?: { recursive?: boolean; mode?: number }): Promise<void>
readdir(path): Promise<Dirent[]>
rm(path, opts?: { recursive?: boolean; force?: boolean }): Promise<void>
rename(oldPath, newPath): Promise<void>
cp(src, dest, opts?: { recursive?: boolean }): Promise<void>

symlink(target, path): Promise<void>
readlink(path): Promise<string>
chmod(path, mode): Promise<void>
utimes(path, mtimeNs: bigint): Promise<void>

scan(input: { path: string; recursive?: boolean }): Promise<VolumeEntry[]>
```

`writeFile` creates missing parent directories. Other operations retain normal POSIX-like behavior.
Encode text with `TextEncoder` and decode with `TextDecoder`.

```ts
type Stat = {
	ino: string
	type: 0 | 1 | 2
	size: bigint
	mode: number
	mtimeNs: bigint
	ctimeNs: bigint
	contentHash?: string
}

type Dirent = { ino: string; name: string; type: 0 | 1 | 2 }
// 0 = regular file, 1 = directory, 2 = symlink

type VolumeEntry = { path: string; type: 'file' | 'dir' }
```

`scan({ recursive: false })` lists direct children; `recursive: true` walks the subtree. It skips
symlinks and returns `[]` when the root does not exist.

The one stream is:

```ts
watch(input: { path: string; recursive?: boolean }): Stream<{ source?: string }>
```

Without `recursive`, it watches one concrete path for content, metadata, create, remove, or replace
changes. With `recursive: true`, it is a structural-change signal for the subtree at
`path` — an entry created, removed or renamed inside it, or the subtree itself being moved. Pair it
with a recursive scan of the same path, and declare it `.coalesce()`d. It is scoped to the volume your
`scopes` bound, so writes outside your prefix never wake you. Recursive watch does not report content
edits to existing children, and it is rate-bounded: a bulk operation wakes you a bounded number of
times ending in a trailing wake, never once per entry.

### Other capability method signatures

```ts
// ai
generateText(input: {
	system?: string
	prompt: string
	temperature?: number
	maxTokens?: number
}): Promise<{ text: string }>

// image
generateImage(input: { prompt: string }): Promise<{
	images: { data: string; mimeType: string }[]
}>

// reader
read(input: { url: string }): Promise<{
	url: string
	title: string
	markdown: string
	siteName?: string
	byline?: string
	publishedAt?: number
	wordCount: number
}>
open(input: { url: string }): Promise<void>

// email
listUnread(input: {
	since?: number
	limit?: number
	accountId?: string
}): Promise<EmailSummary[]>
readDetail(input: {
	id: string
	accountId?: string
	purpose: 'briefing-detail' | 'summarization'
}): Promise<EmailDetail>
markRead(input: {
	id: string
	accountId?: string
}): Promise<{ success: true }>

type EmailSummary = {
	id: string
	from: string
	subject: string
	receivedAt: number
	unread: boolean
	accountId?: string
}
type EmailDetail = EmailSummary & { bodyText: string }

// calendar
listToday(input: {
	timezone: string
	accountId?: string
	now?: number
}): Promise<CalendarEvent[]>
type CalendarEvent = {
	id: string
	title: string
	startsAt: number
	endsAt: number
	location?: string
	accountId?: string
}

// notify
notify(input: {
	id: string
	kind: 'info' | 'error' | 'question'
	title: string
	body: string
	threadId?: string
	route?:
		| { kind: 'chat' }
		| { kind: 'app'; id: string }
		| { kind: 'settings'; pane?: string }
}): void
```

Privileged capability signatures:

```ts
// devkit — used by the Code app, not by an app being authored
compile(input: { slug: string }): Promise<{
	outputs: { path: string; text: string }[]
	diagnostics: Diagnostic[]
}>
typecheck(input: { slug: string }): Promise<{ diagnostics: Diagnostic[] }>
run(input: { slug: string; reset?: boolean }): Promise<{
	previewId: string
	diagnostics: string[]
	preview?: { kind: 'url'; src: string } | { kind: 'window' }
}>
stop(input: { previewId: string }): Promise<void>
install(input: { slug: string }): Promise<{ id: string }>
pack(input: { slug: string }): Promise<{ zip: Uint8Array }>
previewIdFor(slug: string): string

type Diagnostic = {
	file: string
	range: {
		start: { line: number; character: number }
		end: { line: number; character: number }
	}
	severity: 'error' | 'warning' | 'info'
	source: string
	code?: string
	message: string
	related?: { file: string; range: Diagnostic['range']; message: string }[]
}
```

## Final checklist

- Reducer transitions are pure, synchronous, and immutable.
- Reducer state is minimal, JSON-safe, and tolerant of old persisted shapes.
- Public actions have tight schemas, descriptions, and examples.
- Async work lives in procedures; capability effects from edges use commands.
- Every used capability is declared and its host availability is handled.
- High-frequency interaction and large payloads stay out of reducer state.
- GUI code has no direct host access. Only declared browser imports may need the network.
- App Code drafts use platform imports and declared pinned esm.sh imports. Normal packages may use
  pnpm dependencies.
- Package changes pass `pnpm format`, `pnpm typecheck`, `pnpm lint:fix`, and `pnpm test`.
- App Code changes pass `typecheck` (when available) and `compile` or `run`.

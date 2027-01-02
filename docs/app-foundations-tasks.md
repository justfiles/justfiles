# App foundations implementation

Read [the design](app-foundations.md), [app guide](app.md) and checkout instructions. Each task owns the files it names. Keep changes additive and commits independently revertible. Run focused Vitest, TypeScript and Biome checks, plus the builds affected. Record actual results and compatibility risks. Keep public app IDs, actions, documents, persisted fields, capability grants and bundle contracts stable. No changes to either filesystem, Store, Volume, sync, their adapters, storage services or protocols. No iOS product, catalog, new app or dependency on private workspace libraries.

## Order

0. Establish the baseline at 8d7cc04. Save all ten original compiled bundles and compare initial states, capabilities and public action metadata. Exercise Read through the controller on an in-memory Volume. Check a draft, a pushed state, keyboard submission and resize in the original GUIs.
1. A, B, C and D can run independently. Review and integrate each before its consumers. Coordinate only the small interfaces below. The integration owner runs the merged SDK build and compatibility checks.
2. E needs A, B and C. F needs A and B. Share the accepted interfaces with both implementors. The apps are independent once these dependencies land.
3. G verifies the combined system and publishes the authoring guidance. Revert a consumer before removing the API it uses.

## A. Pure composition and window lifetime

Own new modules and tests under packages/app, exports in index.ts and the transition pair type in machine.ts if needed. B owns the dispatcher and its own-property guard. Use the existing root entry, with no DOM or React dependency. Expose a small Part with init and synchronous update returning a required state and optional typed effect and output. Use ordinary functions to lift a child's state, effect and output. Parent sees next child state before handling output. Provide an adapter to a validated t.on or commit edge, including array states. No root output. No dynamic kernel routing or generic keyed registry.

Implement createLocal with per-instance state, synchronous input and notification, an optional effect interpreter receiving a guarded send, and disposal. The caller sends initial and later app snapshots as ordinary inputs. Ensure effects follow the accepted change, handle reentry, and make both success and failure replies composable. No second async validator, protocol or hidden registry. Show the same part under defineApp and local, typed parent output, independent windows, explicit keyed creation/removal, reorder, hostile keys, stale replies after reuse, sibling failure and disposal. Test array state with and without a command. Include type-level checks and a short usage example in the handoff.

## B. Public actions through the service and web

Own packages/app kernel.ts, app.ts, sdk.ts, the edge lookup in machine.ts, relevant host invocation sites and tests. Trace actual GUI, agent, service gateway, preview, runner and Mac calls. Enforce advertised names and audience at public invocation, including an empty action table. A sandbox with no actions method may retain its legacy behavior. No audience means both. The host supplies actor identity. Never trust actor metadata from an iframe. Preserve internal command and subscription delivery, procedure commits, settlement ordering, cache invalidation and errors. Keep the low-level bundle dispatcher available to trusted callers. Avoid duplicated policy or an extra metadata round trip on every dispatch.

Type-check Client against actual public edges and GUI procedures. A compile probe on Read currently admits indexed, saved and agent-only read. Test legitimate GUI load and agent read, rejected cross-audience calls, private commits, reserved prefixes, forged actors, prototype names, invalid payloads, missing metadata and reload. Exercise the real gateway and controller, plus SDK and kernel suites. Do not fix tests by broadly bypassing the public gate. Identify legacy fixtures explicitly.

## C. Portable controls and React renderer

Own packages/app/view.ts, React adapter in react.ts or a sibling, their tests, both package export maps and runtime-specs.ts. Keep @justfiles/app/view headless, with React View exported by @justfiles/app/react. Tree and messages must survive JSON. Use a generic message parameter and a typed action descriptor derived from Client for public calls. The renderer receives a tree and send. No state runner import is necessary. Ensure every public subpath works in an installed SDK, devkit and Vite.

Start with Stack, Text, Button and Field for Read. Support keys, row/column via composition, child button content, disabled/current/pressed, semantic tones, labels, typed flat style tokens and field change and submit. Derive details from apps/read/src/gui.tsx and gui.css. Keep text as text, keyboard activation, composition input and controlled value behavior. Avoid CSS in the data, generic component registries, a custom reconciler and new dependencies. Supply a tiny JSON fixture with a real control sequence, type tests, round trip and renderer tests. Give E a small example and describe the data emitted on edit. Integration tests across sizes and light/dark belong in G.

## D. Repeated React mounts

Own only the GUI modules of Files, Notes, Crossword, Pixel, Paint, Draw and Icon. Replace duplicate root creation, updates and teardown with the existing defineReactGUI. Keep StrictMode inside each caller, preserve app-specific normalization for null and old snapshots, dialog, CSS, effects and cleanup. Inspect every mount for extra responsibilities. Leave Code's imperative editor and Read alone. No SDK option or new framework. Run all seven app builds, typechecks and tests and describe any deliberate exception.

## E. Read vertical migration

Own apps/read. Keep the app contract and the browser document viewer. Move meaningful controls into a headless view module using C and window interactions into A. Use the add field and save action, read controls and a confirmation with child output. Keep app state authoritative. Preserve unsent edits during pushes, avoid duplicate deletes, and discard a confirmation if its target disappears or changes identity. Preserve focus on opening and cancel, keyboard and paste, failure feedback, URL and PDF handling, text selection and narrow Back. Web-specific presentation can remain beside the portable regions. Preserve the existing layout in both themes. Avoid simulating document editing in the shared primitives.

Test through messages, including draft/push races, stale and duplicate confirmation and two windows. Run the existing tests against an in-memory Volume and check the bundle. Document remaining platform-only surfaces. G checks live rendered behavior.

## F. Dictionary headless window state

Own apps/dictionary. Drive pending lookup, draft ownership, notice, retries and pushed results through A. Keep the framework-free DOM, styles, keyboard, focus, normalization, safe text insertion and current request checks. Preserve the durable procedure and private learning context. No new React runtime. Test a lookup pending during updates, an agent query with and without a draft, rejected lookup, retry, independent mounts and unmount before completion. Run tests, typecheck and build. Check imports in the resulting GUI.

## G. Integration gate

The integration owner reviews changes, requests fixes from implementors, and accepts only scoped commits. Re-run baseline comparisons, old bundles on the new kernel, a real app action through Ghost's controller and rendered Chromium tests at wide and narrow sizes including light and dark. Verify the package tarball in an isolated consumer, devkit runtime, web/service and affected hosts, all ten app builds, tests and typechecks. Verify no filesystem diff. Check the fixture with Swift if useful. Document public APIs, boundaries and deferred capabilities in the author guide. Keep generated templates working with the published SDK and avoid referencing unreleased exports in them.

# JustFiles app foundations

Design for the existing web, service and shared desktop app stack. Based on main at 8d7cc04. Proposed 2027-01-02. This describes the target and its tests. See the app author guide for the API that ships today.

## Purpose and limits

A person and Ghost work on the same documents through the same app rules. App authors should be able to write a small app with ordinary TypeScript, a handful of controls and no knowledge of transport, lifecycle bookkeeping or the filesystem implementation. A window can keep its own query and unfinished edits while another client changes the document. A future native view should be able to consume the same presentation and send the same actions.

This release refactors the existing ten applications, app SDK, web client and service paths that execute them. Preserve the Mac host's existing web bundle contract. No production iOS app, native storage, new app marketplace, third-party installation model, new Tasks product or new sync protocol. Swift may be used for a disposable decoding check. Do not change either filesystem implementation, its interfaces, adapters, remote service, storage format, conflict resolution or sync loop. Use the existing Volume capability, injected stores and host lifecycle. If a minimum guarantee is missing, document it at the call site and bring it back for a decision. Never work around it with a second file database.

## Existing contracts to keep

- Every app already uses defineApp. The SDK compiles named transitions, procedures, subscriptions and capability declarations into an app bundle. The web worker, cloud worker and Mac daemon must continue to run old bundles. The agent sees semantic JSON and a typed public action list. The GUI has a typed client over invoke and subscribe.
- Preserve installed IDs, entry names, public schemas and response behavior. Preserve stored state and document paths. Read representative prior snapshots in tests. A missing new optional field must have a safe default. Avoid migrations by keeping private GUI state out of persisted app state and leaving existing semantic fields intact. Read's current document and user-selected text can inform Ghost. Showing the list instead of the article in a narrow window is a private choice.
- Keep the existing sandbox, worker, iframe and app controller boundaries. Use the current app.js and gui.js artifacts. The GUI bundle may import the portable authoring API and web renderer. No new manifest field or server round trip is needed for a control tree that stays in the GUI. Old mounts, DOM apps and React apps remain valid. Add an artifact version only when a second independent reader needs it.
- The kernel accepts Volume. Services consume public app actions. No app needs a raw Store, sync handle, credentials or extra capability to participate. The current app package and build tools must remain usable outside this workspace.

## State, ownership and messages

Use a shared pure transition definition. Each transition reads its own state plus a validated input and returns next state with optional work and an optional typed output for the immediate owner. Keep existing t.on, commit, command result and subscription handlers compatible. The lower-level machine knows nothing about DOM, transport, persistence, actors or capabilities. Compose pure synchronous definitions before compiling the root. Schema validation can be asynchronous. Validate a message once at its owning boundary and apply it to the latest accepted state. A pending validation must not allow a second action to overtake the first.

Prefer a narrow typed representation of a step with named fields for new composition. Existing transitions also return a state or a pair of state and command. Normalize at an explicit boundary. An array used as application data must not be confused with a command pair in the new API. Preserve identity on a no-op where possible. A reducer may be retried, so no time, randomness, IO, mutable shared defaults or stateful callbacks inside it.

Three owners suffice.

1. The kernel owns durable semantic state. Validate and serialize root changes per app. Existing guarded commits can retry when sync wins a race. Only accepted work may reach the outside world. App data and semantic agent context retain their established meaning.
2. Each GUI mount owns its own local state. Create and release that state with the mount. Accept the initial nullable snapshot, subsequent app pushes and private input. Compute views from the latest app state, local state and size environment. Local actions never appear in the public action registry or trigger a persisted write by default. A request for an app action crosses the existing client boundary, with normal authorization and failure reporting. It is a separate transaction.
3. The platform control owns focus, hover, in-progress input composition, scroll physics and pointer capture. Put recoverable drafts or a search term needed by another control in a longer-lived local owner. Preserve a draft through an unrelated app update. Keep Notes' conflict policy and write ordering.

### Composition without a second UI reconciler

A plain helper is enough for a stateless row. For stateful parts, group named children and address collections by stable data keys. The parent owns lifetime. Each child owns its initial state, transition rules and any typed outputs. No mount discovery, mutable global registry, positional identity, implicit effects from render or arbitrary access to an ancestor. A projected list or sorted search result is never evidence of deletion. Discard transient state on explicit reset, authoritative removal or window teardown. Validate keys and messages, including names inherited from Object.prototype. A stale event must not recreate a deleted item.

Route parent input down to the selected child. On return, install the child's next state before consuming its output. For example, a confirmation returns confirmed. Its owner knows the article ID, closes the dialog and requests removal. The child needs no article or kernel knowledge. Apply the composed change once. A parent may translate an output again or coordinate a sibling through shared inputs. Avoid synchronous dispatch loops. Do not manufacture a public action for every child handler. If a button can use a known message directly, skip the child altogether.

### Effects and lifecycle

Use commands for one-shot work and subscriptions for the streams wanted by the current state. Keep the existing procedure facility for longer imperative workflows. A pure child can return an effect description. Lift the result address through the same parent path as the input, including every leaf of a parallel batch. Route both successes and failures. Include the owning instance and a request identity for replaceable work. Check them at reduction time. Ignore an obsolete completion after a switch, removal or reuse of a key. A result destination never grants permission. Capability names, scopes and actor identity remain host decisions.

Run commands after the state transaction succeeds, outside the reducer queue. A batch has independent outcomes and no ordering guarantee. Use a result transition or procedure for dependencies. A stopped stream must not update a new owner and a late attach must be torn down. Preserve coalescing for idempotent refreshes. Never coalesce accumulating writes. A discarded callback cannot undo an external write. Retain guarded writes and explicit error handling. No claims of crash-safe or exactly-once external work from a memory queue.

Keep local effects bounded by window lifetime. UI-only effects include focus, an intent to invoke an existing app action and the response for the requesting window. Closing a window releases resources and prevents pending callbacks touching the next mount. Keep the app operation's result visible through regular kernel state where appropriate. Avoid a general effects language or a second scheduler if existing primitives suffice.

## Portable presentation

Start with a small data-only tree. Construct it with ordinary TypeScript functions, keys and serializable message descriptors. A view cannot dispatch during rendering. Use actual client parameter types for app events. Keep private messages separate. Validate public invocations at the receiving boundary even when construction is typed. No closures, user code evaluation, DOM handles or platform objects in a portable view. Use text nodes for untrusted strings.

Start with Stack, Text and Button. Add a field for genuine text entry when required. Row and column choose an axis. Cards, toolbars and list rows are compositions. Add controls only for missing behavior such as native text editing, accessible selection or a document surface. Styles are flat typed properties. Compose with object spread, use semantic theme tokens, support dark mode, preserve keyboard navigation, labels, focus and reduced motion. Keep interaction state on the platform. Use available container width rather than device identity. Let ordinary rows wrap. Let the shared list/detail helper choose panes, preserve selection and expose Back at narrow widths. A layout change does not dispatch app actions.

Use the existing React host for web controls where it fits. Keep portable descriptions independent of React and of json-render. The earlier renderer trial proves simple actions can travel as data. Do not adopt a second expression language, render protocol or custom React reconciler without demonstrating a net reduction in code. Prefer an SDK entry that does not make a headless app depend on React. Verify package exports, emitted declarations, GUI bundling, app dev server, preview tooling and the standalone consumer. The platform should never need an app-specific branch to support a composed control.

## Web, service and migration

Use the same semantic action vocabulary on the web, app controller, service gateway and Ghost. Enforce public visibility at invocation as well as discovery. Keep private commits, capability results and subscription messages reachable only by their internal callers. Preserve legitimate procedure dispatch, actor behavior and error responses. Test the actual public boundary, including omitted audiences, malformed messages and errors. Do not introduce a new endpoint just to carry view data.

Ship the shared SDK alongside compatibility tests before moving applications. Existing apps inherit machine improvements through defineApp. Avoid a ten-app rename or placeholder wrappers. Each migration must have a behavioral reason, documented tests and a clean rollback to old clients.

- Read is the first vertical test. Keep saving, opening, read flags, search/filter behavior, confirmation, selection, Markdown and PDF. Exercise a real portable control sequence, private window state, agent updates during interaction and file effects through the existing test host. Keep native browser integrations local. No new offline ingestion product in this refactor.
- Dictionary is the second form and asynchronous lookup case. Preserve normalization, private learning context, current request checks and result/error state.
- Files and Notes exercise watches, scoped paths, navigation and editing. Preserve all existing user data and file formats. Code must keep devkit permissions, drafts and existing editor integration.
- Crossword, Pixel, Paint, Draw and Icon exercise keyboard, pointer, custom drawing and AI behavior. Keep those specialist surfaces. Consolidate shared mount or machine behavior where real duplication exists. Verify each existing app even when a migration is entirely inherited. Preserve current service, Mac and browser clients.
- Update the author guide and generated examples where the published SDK supports them. Do not leave a template that only builds against workspace-only paths or an unpublished release.

## Verification and release criteria

Use deterministic unit tests for named and keyed composition, child outputs, ignored late replies and typed local versus public actions. Exercise the existing kernel with an in-memory Volume and realistic old states. Test a delayed result, two window instances, key reuse, a reordered list, sibling failure, teardown, agent mutation and repeated confirmation. Include a real rendered web path with input, resize and keyboard interactions. Compare the files and public state seen by the agent before and after. Include a JSON round-trip fixture for future Swift evaluation.

Run targeted tests, typecheck and formatter checks at each step. On the integration branch, run the app and service suites, build the published SDK shape and all ten first-party bundles, check the relevant host builds and verify the diff excludes filesystem changes. Record environmental failures explicitly. Keep commits independently reviewable. Roll back a migrated surface by reverting its adoption commit while leaving additive host support in place. Never require reverting user files.

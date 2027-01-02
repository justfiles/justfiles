# Portable UI for all ten apps

Follow-up to [app foundations](app-foundations.md), starting at bd955b31. The first pass established the SDK and proved isolated regions. This pass migrates the apps. Preserve how they look and behave, including small windows, keyboard shortcuts, focus, pointer input, themes, old documents and interactions with Ghost.

## Completion rule

Each app defines its ordinary screens and controls as headless TypeScript functions of explicit state. A view describes text, structure, controls, current choices, keys, labels and typed event messages. The tree and example messages must survive JSON. Render the descriptors with the shared renderer. Drive meaningful window interactions by pure Parts. Use existing controllers where they own resources, IO or editing transactions. No dummy Parts, forwarding every event through a no-op reducer, wrapping a whole screen as one opaque node or leaving a parallel old GUI. Exercise the views through their messages in tests.

Keep document and device operations on the host. A portable view can describe a document to open, a scene to present or the editor that belongs in a pane. Only the web boundary can create an object URL, coordinate clipboard access, position a menu, paint pixels or own a live editor. Keep those boundaries small and document them for each app. A future Swift host will need its own implementations. No iOS runtime, open ecosystem, new protocol, kernel action, persisted field, FS, Store, Volume, sync, adapter or neo-fs change.

## How to compose

Prefer ordinary functions and keyed data, using stack, text, field and button. Repeated tools, swatches, action bars, gallery rows and menus are compositions. Add only semantics demanded by concrete controls. Examples are choosing from a set of sizes or templates, color input, checked state and named links. Preserve native controls, keyboard navigation, accessible labels and form semantics. Use flat typed tokens and semantic keys. Keep CSS, refs, focus, event objects and imperative handles out of the data. Never put callbacks, rendered HTML, file bytes or mutable editor models in a message. Do not turn each app's widgets into SDK types.

Platform-owned surfaces need a way to sit within a portable composition. Prefer placing a small number of independently testable regions next to each surface in the web shell. Where essential for ordering and reuse, allow a named leaf with a typed payload and an explicit host renderer. Do not build a general component registry, expression language or reconciler. Preserve input identity and composition on pushed state. Put specialized browser behavior on the smallest enclosing element or attach it at the renderer boundary.

Each local rule uses the same Part as the app layer. For pure synchronous local state, React can hold a Part with useReducer. For reply-bearing effects use createLocal, subscribe at the mount boundary and dispose on teardown. Observe StrictMode, stale replies, reentry and input stability. Keep platform interaction details like pointer capture in React or the DOM. Retain existing file buffers, conflict policies, undo ownership, subscriptions, connection lifecycles and save ordering. The kernel and app contracts are frozen.

## Order and evidence

Review the contract against actual controls before implementing it. Integrate the SDK first. Migrate independent apps in parallel in separate worktrees under the agreed interface, pair related consumers when they can share code, and review the output against both the old app and its peers. Each task must name the remaining host surface. Reject abstractions justified only by speculation, unsupported controls disguised as text, and superficial imports.

Check the old and new app contracts, build and typecheck all apps, verify installed SDK and Code preview support, run relevant SDK, host and app tests. Compare rendered apps in Chromium with identical fixtures and exercise interactions on real bundles. Keep a record of remaining web boundaries and limitations. A passing import check alone proves little.

## Review decisions

Agreed with Steve after inspecting the ten apps. Use one renderer, including in Dictionary. This adds React to Dictionary's GUI. The headless SDK stays independent. Keep ordinary form and toolbar controls in the tree. Use the same rule in overlays, context menus and presentation modes. A host may render several trees at genuine lifetime boundaries. Avoid fragmenting a screen into single-button roots.

Identity among siblings is a key. A semantic name identifies a purpose and may repeat. Web styling targets data-name and state attributes. Scope focus and event delegation to the relevant root and disambiguate repeated targets by key and region. A specialized leaf carries a name and optional ID. The host supplies the matching live resources. Preserve its position, ancestors and keys across data pushes and responsive layout changes. Keep the editor mounted while changing toolbars. A leaf may contain third-party controls or a separately mounted portable region such as a tree context menu. Do not hide hand-written app controls inside a leaf.

Keep text editing, selection, IME and keyboard behavior native. Add discrete choice, checked input and color because each has distinct value or interaction semantics. Keep shortcut handling to a few unmodified named keys in controls. A handled event must not also trigger an ancestor. Host command shortcuts and pointer events translate into the same messages used by the controls. The renderer checks link protocols before supplying an href. Standalone links keep browser behavior. Embedded links send the app's open message.

Use createLocal at a mount boundary for effectful rules. Keep the mount outside React's StrictMode renders. Reuse shared glue for Read and Dictionary when both need the same lifecycle. For isolated synchronous rules, use React's reducer with a pure, effect-free Part and derive the view from current props. Avoid mirrored app snapshots. See [implementation tasks](portable-apps-tasks.md).

## What the web host still owns

All ten apps use the same React renderer for their controls. For example, Draw describes each gallery tile as a button with a thumbnail and title. The message carries the drawing path. The host looks up the scene and renders the thumbnail. A second renderer can reuse the tile and its behavior if it can draw the thumbnail and handle the open command.

| App | Portable UI | Web responsibilities |
| --- | --- | --- |
| Read | Inbox, add form, reader controls, pending saves, errors and confirmations | Markdown and inline links, PDF frame, object URLs, selection, paste and clipboard |
| Dictionary | Lookup, loading, definitions, examples, synonyms and retry | Mount, focus and selection restoration |
| Files | Layout, path and metadata, preview states, text, visibility controls and context menu | Pierre tree, menu placement, image data, divider geometry and pointer capture |
| Notes | Search, results, list modes, naming, conflicts, move picker and row menus | Editor and buffer, Pierre tree, menu placement, move glyph, divider, shortcuts, drop and import |
| Code | Projects, templates, settings, confirmations, editor controls and diagnostics | CodeMirror, Pierre tree, split pane, preview frame, icon image, file chooser and downloads |
| Crossword | Setup, puzzle grid, clues, checks, reveal and completion | Window keyboard events and responsive sizing |
| Paint | Tools, palette, brush size, history and save feedback | Canvas, pointer input, bitmap history, color sample, size dots and PNG encoding |
| Pixel | Tools, palette, size, zoom, grid, history and resize confirmation request | Canvas, pointer input, shortcuts and host dialog |
| Draw | Naming, gallery, presentation controls and slide position | Excalidraw, scene persistence, thumbnails, presentation viewport and input capture, host dialogs |
| Icon | Naming, projects, grid, color, preview labels and export controls | Excalidraw, scene persistence, thumbnails, camera, grid overlay, preview graphics, export and host dialog |

CSS still defines web layout and appearance. The host also owns focus, platform shortcuts, subscriptions and teardown wherever needed. The SDK does not interpret markup in user documents or change the source templates that Code generates. See [the author guide](app.md) for examples. The [Read notes](../apps/read/README.md) cover the existing sandbox restriction on embedded PDFs.

## Migration results

All ten app manifests and headless bundles match the saved builds at bd955b31 byte for byte. Initial states, actions and capabilities match the original contract snapshots. The window tests exercise messages without React. Chromium checks also exercised the built apps with a temporary Volume, agent updates, sandbox dialogs and simulated responses. The screen comparisons covered desktop and narrow windows, plus desktop dark mode.

The main visible change is Pixel's toolbar. It wraps so that size and Clear remain reachable on narrow screens. Code settings scroll in short windows. Files and Paint surface failures that could previously be missed. Dictionary now bundles the shared React renderer, increasing its compressed GUI from about 10 KB to 78 KB.

Draw and Icon share the private `@justfiles/drawing` package. The canvas stays mounted behind the gallery. A single draft operation can run per window. After a delayed read, confirmation or save, the operation checks that it still belongs to the same document. The host freezes editing during naming and keeps the name for retry if the save fails. Notes applies the same principle to title submission, folder selection and row menus.

The UI guards cover the lifetime of a window. The existing save action acknowledges dispatch before the file write completes. A rapid switch back can still read an earlier version, and a dispatched operation may finish after the window moves on. Stronger write guarantees belong to the later storage work.

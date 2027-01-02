# All-app migration tasks

Read [the design](portable-apps.md), [author guide](app.md), the target app's documentation and checkout instructions. Baseline bd955b31. The integration owner retains old bundles and 19 rendered states covering all ten apps. Review scope, behavior, code simplicity and baseline parity before accepting each change. Revert a consumer before an SDK feature it uses.

## Common acceptance

- Own only the named app GUI source, styles, GUI tests and related app docs, except for SDK task S. Preserve app.ts, capabilities, action visibility, saved data, drafts, host messages and bundle entry contracts. No storage, sync, neo-fs, service, iOS, catalog or open platform work.
- Describe the entire ordinary UI with typed views in headless modules. A view takes explicit values and returns data. No JSX, closures, browser globals, CSS selectors or opaque untyped props in these descriptions. Prefer one tree per screen. Use the ordinary View renderer and adapt existing CSS to its markup. Keep app-specific visual styling local. Components are functions. Preserve labels, shortcuts, focus, IME, day/night themes and narrow layouts. Audit all screens and secondary modules, including popups and transient states.
- Use the SDK Part for meaningful private rules. Feed the same messages from keyboard and pointer actions. An effect-free Part can be held in React via useReducer. Pass current app data into projections and relevant inputs. For asynchronous rules use createLocal with an interpreter outside React render, or preserve a working resource controller. Maintain disposal, guard stale replies and preserve StrictMode wherever already used. No second copy of an editor model, no generic store, no parallel legacy UI.
- Prove JSON round trips, controls to typed messages to actual transitions, pushed state, identity and any dangerous operations. Exercise at least one nontrivial interaction per app. Keep and adapt existing behavioral tests. Run focused Vitest, typecheck, build and Biome. Record host-only boundaries and any parity risks. A shell may translate events, do IO, own focus, capture pointers and mount native interfaces. An ordinary button, text entry, status, confirmation, empty state or list must not be hand-rendered there.

## S. Shared controls and React renderer

Own packages/app/view.ts, react.ts and focused tests. Keep current four constructors and old fixtures compatible. No new dependencies or export paths. Preserve inference for nested heterogeneous messages and restrict button content to non-interactive nodes. The following is the shared contract.

- All nodes accept optional name, emitted as data-name. Keys remain data-key. Keep flat tokens. Text supports heading levels 1, 2 and 3 and existing true for level 2. Stack accepts accessible label, role and modal state where relevant. Include menu, menuitem (button), dialog, alertdialog, alert, list, listitem, group and status semantics as needed. Button accepts hint, swatch, expanded and href. Emit hint as title, swatch as the background color, and expanded as aria-expanded. Preserve pressed, current, disabled, primary and plain. Links only allow absolute http(s), with native standalone navigation and exactly one press in a frame. No unsafe or disabled href.
- New constructors color({label,change}), toggle({label,change}) and choice({label,options,change}) use native color, checkbox and select. Follow field's tagged change descriptor and widen value to string or boolean as appropriate. Options contain string value and label. Support disabled, hint and showLabel. Field gains showLabel, readOnly, autofocus, spellcheck, invalid, focus and blur messages as appropriate. Preserve controlled input, multiline and composition behavior.
- Optional keys on field and stack map bare Escape, ArrowUp, ArrowDown and Delete to typed messages. Respect IME, modifiers, already handled events and nested controls. Keep submit for Enter. Do not steal editing keys unless bound.
- surface({name, id?, key?}) denotes a platform leaf. Default its key to id where present. Allow an inline graphic within a button. View accepts an optional surface callback taking the leaf and returning React content. Keep identity stable. Report missing surface implementations clearly. Provide one small shared headless find(node, {name?,key?}) for tests, matching both supplied criteria. Keep new API compact. Check devkit, JSON, renderer events, links and type inference with the existing suites.

## R. Read reference, after S

Own apps/read. Build one data tree for list and reader layout, pending and failed rows, links, empty states, action bar, narrow Back, failure notices, recovery, confirmation and alert semantics. Preserve the window Part, separate drafts, stale confirmation protection and article identity. Keep Markdown, PDF, external document links, selection, file paste, object URLs and focus in the host. Protect against stale loads and accidental refresh loops. Test an embedded link, Escape from a focused button and a pushed replacement during confirmation. Keep existing keyboard and paste paths.

## D. Dictionary reference, after S, parallel with R

Own apps/dictionary including package and Vite configuration. Integration owner updates lockfile. Use the React renderer for the whole screen with the existing dictionaryWindow Part. Use the same React dependency convention as a sibling app. Preserve safe literal model text, numbered definitions, examples, translations, synonyms, lookup validation, skeleton, error and retry. Account for the initial and restored focus, caret and selection across pushes. Adapt the existing DOM stub tests to prove the same behavior at suitable boundaries. Preserve pending guards, stale answer handling and private context. Report which mount code is identical to Read.

## Review gate before remaining apps

Review S against both references, Notes search, Code settings and a thumbnail button. Extract only genuinely repeated lifecycle glue. Verify browser inputs, devkit and standalone SDK. Freeze names and usage examples before parallel consumers. If an actual requirement is missing, coordinate one SDK change with the integration owner.

## N. Notes

Own apps/notes. Migrate the main controls, shared search results with Create and Scratch, docked and dropdown modes, status, conflicts, title, scratch naming and actions, Move picker, tree context menu and name form. Use Parts for local search navigation and menu or picker interactions. Keep query, index and create behavior consistent under live updates. Preserve keyboard navigation, mouse hover, selection scroll, blur/Enter rename ordering, Esc, focus restoration, shortcuts, moving into an existing or new folder and explicit destructive confirmation. Preserve existing buffer and import controllers. The editing textarea, Pierre tree, splitter, drop, shortcut and file import operations remain web boundaries. Keep the editor mounted across ordinary updates. Test changes while editing, move selection and cancellation, scratch and conflict actions.

## C. Code

Own apps/code GUI, including controls, screens and editor-screen. Migrate gallery, duplicate names, new project, template choice, settings, imports, errors, export, deletion and editor toolbars, paths, build feedback and diagnostics. Move form rules to Parts. Preserve derived IDs until manually edited, serialization of open/leave, validation, busy guards, native keyboard submission, disabled controls, preview stop and teardown. Keep the existing controller, CodeMirror, Pierre tree, file chooser, iframe and split sizing on the host. Preserve editor lifetime under settings and updates. Verify gallery to project, settings cancel and confirmation, typecheck and dev-server behavior. No devkit or generated-template edits.

## F. Files

Own apps/files. Headless sidebar and main layout, mode, title, path and size, error, loading, empty, truncation and preview states plus a portable Pierre context menu. Represent image and tree by surfaces. Make sidebar geometry, preview request identity and guarded two-click deletion explicit local rules. Preserve scope filtering, hidden toggle, tree-specific incremental updates and context positioning. Check stale preview after selection changes, menu retarget, keyboard resize and bounds. Never touch file operations.

## X. Crossword

Own apps/crossword. Describe setup, standby, briefing, errors, entire playable grid and clues, checks, reveal and completion using composition. Each playable cell is a keyed button. Keep block cells inert. A Part owns selection, direction and navigation. Preserve keyboard, click, focus, crossing and solved behavior, and avoid any change to the puzzle or agent algorithms. Keep window keys and responsive grid sizing in the host when needed. Test both waiting phases and a playable puzzle with changing clues and grid.

## P. Pixel and Paint

Own apps/pixel and apps/paint. Describe full toolbars, statuses, tools, sizes, palettes, transparency, custom color, grid, zoom, resize, busy and history controls. Use Parts for Pixel zoom and grid, Paint save lifecycle and private decisions. Preserve native canvas pointer capture, previews, keyboard, history, file and bitmap ownership. Keep canvas mounted across tool and palette changes. Test size and zoom limits, palette choices, disabled states and save completion or failure. Compose matching controls consistently across both apps without importing a sibling app.

## I. Draw and Icon

Own apps/draw and apps/icon. Migrate galleries, keyed thumbnail buttons, toolbars, naming, status, presentation navigation in present.tsx, icon export, grid, background controls and preview labels. Use Parts for naming, presentation, options and export state as applicable. Preserve Excalidraw instance lifetime, scene reconciliation, onChange guards, save ordering, output overlay, capture, shortcuts and existing presentation gestures. Keep rendered scenes, thumbnails and preview graphics on the host. Test identity, cancellation, export guards and slide bounds. Avoid duplicating data or scene bytes inside views.

## Integration

Verify all ten apps against the saved contracts and runnable bundles. Check every remaining JSX control and each host surface. Compare rendered output and interaction traces, investigate deltas, review code and request revisions before accepting. Run app and SDK checks, affected hosts and devkit, package consumer and filesystem diff. Document the API and exact remaining host surfaces.

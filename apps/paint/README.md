# Paint

A persistent pixel drawing app for JustFiles.

Paint keeps its working document as a compact, replayable operation log. Strokes, shapes, fills,
undo, redo, and autosave remain local to the GUI; the app reducer stores only semantic tool and file
state.

- `src/view.ts` describes the whole screen as one tree of data, and `src/save.ts` keeps the state of a
  PNG save private to one window. Both run without React or the DOM.
- `src/gui.tsx` draws the canvas, current color and brush size dots. It handles pointer capture,
  stroke and shape previews, PNG export and styles. It also flushes the draft when the page hides.

## Develop

```sh
pnpm install
pnpm dev
```

`pnpm dev` boots a local host that emulates the JustFiles runtime, so no separate installation is
required.

## Check

```sh
pnpm typecheck
pnpm lint
pnpm test
pnpm format
```

## Build

```sh
pnpm build
```

The build writes `dist/manifest.json`, `app.js`, `gui.js`, and `icon.png`.

## Release

Bump `version` in `package.json` and merge to `main`. The release workflow verifies and builds the
app, then publishes the contents of `dist/` as `paint.zip` on a `v<version>` GitHub release.

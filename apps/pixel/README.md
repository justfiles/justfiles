# @justfiles/app-pixel

An indexed pixel-art editor for the [Just Computer](https://justcomputer.app) App Store,
built on [`@justfiles/app`](https://www.npmjs.com/package/@justfiles/app). The
artwork lives in reducer state as a palette-indexed char grid, so an agent can
read and edit the picture directly.

```sh
pnpm install
pnpm dev      # develop
pnpm build    # emit dist/manifest.json, dist/app.js, dist/gui.js
```

Bundle id: `justfiles.pixel`.

## Code

- `src/app.ts` owns the artwork, the active tool and the active colour, shared with the agent.
- `src/window.ts` keeps the zoom and the grid lines private to one window. It also drops a confirmed
  resize when the window has closed or the pixels have changed since it asked.
- `src/view.ts` describes the whole screen as one tree of data. Both it and the window module run
  without React or the DOM.
- `src/gui.tsx` draws the canvas and handles pointer capture, stroke and shape previews,
  and styling. It also keeps the undo timeline and asks the
  host to confirm a resize.

## Agent text I/O

The canvas is a palette-indexed char grid, so an agent reads and writes it as
plain text — no JSON coordinate lists.

**See the canvas** — `show` returns the `.pixel` text (palette legend + grid),
the same format `setGrid` accepts:

```sh
app run --id justfiles.pixel show
app run --id justfiles.pixel show ruler=true   # overlay 0-based col/row numbers (read-only view)
```

`show` prints the `.pixel` text as-is (the `app` command's output is plain text),
so it pipes straight back into `setGrid` (or into a file):

```sh
app run --id justfiles.pixel show | app run --id justfiles.pixel setGrid --stdin grid
```

**Draw** — pipe a char grid into `setGrid` via `--stdin grid` (heredoc or `|`):

```sh
app run --id justfiles.pixel setGrid --stdin grid <<'EOF'
................
..666......666..
.66666....66666.
.66666666666666.
EOF
```

Per cell: `0-9 a-z A-Z` set that palette index (1..62); `.` sets transparent
(erases); a **space** leaves the existing pixel untouched (skip); blank lines and
`# comment` lines are ignored. Pass `x`/`y` to stamp a patch at an origin without
redrawing the whole canvas (clipped to the edges; short rows skip their missing
right-hand cells):

```sh
printf '.66.\n.66.' | app run --id justfiles.pixel setGrid x=6 y=8 --stdin grid
```

If the piped text is a full `.pixel` document (first line `pixel <version>`) it
replaces the whole canvas and palette (`x`/`y` ignored) — e.g. paste back an
edited `show` dump.

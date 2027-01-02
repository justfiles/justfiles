# Files

Browse and preview files in JustFiles.

Files watches the JustFiles volume, shows its directory tree, previews text and images, and
tracks changes to the open file.

## Structure

- `src/app.ts` owns the selection and the hidden-files switch shared with Ghost, and every file
  operation.
- `src/window.ts` decides which preview replies to accept, how wide the sidebar can be,
  and when a second click confirms a deletion.
- `src/view.ts` describes the whole screen as one tree of data, and the menu of a tree item as
  another. Both modules run without React or the DOM.
- `src/gui.tsx` mounts the Pierre file tree, sidebar resize handle and image preview.
  It also loads folders into the tree, places the item menu and handles ⌘⇧.
- `src/gui.css` finds each part of the tree by its `data-name`.

The preview ignores a reply for a file that is no longer selected, or for an older version of it. The
item menu deletes on its second click. Closing it, or opening it on another item, starts over.

## Develop

```sh
pnpm install
pnpm dev
```

`pnpm dev` starts a local host that emulates the JustFiles runtime.

To run this build in a local Frieren host, start the watch build:

```sh
pnpm build --watch
```

The build prints its local store URL. Start Frieren with that URL:

```sh
VITE_FRIEREN_DEV_APP_STORE=http://localhost:4173/store.json pnpm dev
```

## Check

```sh
pnpm format
pnpm typecheck
pnpm lint:fix
pnpm test
```

## Build

```sh
pnpm build
```

The build writes the app bundle to `dist/`.

## Release

Increase `version` in `package.json` and merge the change to `main`.

The release workflow runs the checks, builds the app, and creates the matching
`v<version>` GitHub release.

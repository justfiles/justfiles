# Read

A read-later viewer over the shared `/reading` folder. The folder owns the documents and
`info.json` sidecars. The app keeps only a derived list, the open item, and the current text
selection in reducer state.

Item folders keep readable title-based names. A hidden `/.index` tree maps SHA-256 identities to
those folders, so repeated URLs, pasted text, and PDFs can be found without scanning the library.
`refresh` adds missing index entries for folders saved by older versions.

## Structure

- `src/app.ts` owns the list, open item, read filter and selected text shared with Ghost.
- `src/window.ts` keeps drafts, narrow-window navigation, confirmations and errors private to one
  window. Closing the window discards this state.
- `src/view.ts` describes the whole screen as one tree of data: both panes, the links, the failure
  notices and the deletion prompt. Both the view and window modules run without React or the DOM.
- `src/gui.tsx` draws the tree's two surfaces, the Markdown text and the PDF, and handles what needs
  a browser: loading the document, links inside an article, text selection, the clipboard and focus.
- `src/gui.css` finds each part of the tree by its `data-name`.

A failed save returns the draft to an empty field. If you've already started another draft, the
failed one gets a separate Retry button. A deletion prompt closes when someone else deletes or
replaces the item.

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

URL extraction uses the host's `reader` capability. Pasted Markdown and files added through Files
work without network access.

Press Command-V or Control-V anywhere in the app to save a URL, a PDF, or text with at least 200
characters. Saving a URL already in the library opens the existing item instead of fetching it again.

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

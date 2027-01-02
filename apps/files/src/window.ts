// What one Files window keeps to itself: the file it is reading, the width of its sidebar
// and a deletion waiting for its second click. The selection and the hidden-files switch
// stay in the app, where the agent sees them too.
import { type Client, createLocal, type Local, type Part } from '@justfiles/app'
import { type FilesApp, type FilesState, isUserFacing } from './app.ts'

// The selected file, unless the current mode hides it. The selection itself stays, so
// showing all files brings it back.
export function visiblePath({ currentViewing, showHidden }: FilesState): string | null {
	return currentViewing && (showHidden || isUserFacing(currentViewing)) ? currentViewing : null
}

type PreviewFile = Awaited<ReturnType<Client<FilesApp>['readFile']>>
type Page = PreviewFile | { error: string }

export type Preview = {
	path: string | null
	// Changes each time the open file changes on disk.
	revision: number
	// The latest read. A reply to any other one is stale.
	request: number
	// Null until the file is here.
	page: Page | null
}

export type PreviewMessage =
	| { type: 'show'; path: string | null; revision: number }
	| { type: 'read'; request: number; page: Page }

type Read = { request: number; path: string }

export const preview: Part<Preview, PreviewMessage, Read> = {
	init: { path: null, revision: 0, request: 0, page: null },
	update(state, message) {
		if (message.type === 'read')
			return { state: message.request === state.request ? { ...state, page: message.page } : state }
		const { path, revision } = message
		if (path === state.path && revision === state.revision) return { state }
		const request = state.request + 1
		// An edited file stays on screen while it is read again.
		const kept = path === state.path && state.page && !('error' in state.page)
		return {
			state: { path, revision, request, page: kept ? state.page : null },
			effect: path === null ? undefined : { request, path }
		}
	}
}

// Call once per mount.
export function openPreview(
	client: Pick<Client<FilesApp>, 'readFile'>
): Local<Preview, PreviewMessage> {
	return createLocal(preview, ({ request, path }, send) => {
		const reply = (page: Page) => send({ type: 'read', request, page })
		client.readFile({ path }).then(reply, (error) => reply({ error: errorText(error) }))
	})
}

export type Sidebar = {
	width: number
	// Where a drag began, and how wide the sidebar was then.
	drag: { x: number; width: number } | null
}

export type SidebarMessage =
	| { type: 'grab' | 'drag'; x: number }
	| { type: 'drop' }
	| { type: 'nudge'; by: number }

export const sidebar: Part<Sidebar, SidebarMessage> = {
	init: { width: 224, drag: null },
	update(state, message) {
		const { width, drag } = state
		switch (message.type) {
			case 'grab':
				return { state: { width, drag: { x: message.x, width } } }
			case 'drag':
				if (!drag) return { state }
				return { state: { width: clampWidth(drag.width + message.x - drag.x), drag } }
			case 'drop':
				return { state: { width, drag: null } }
			case 'nudge':
				return { state: { width: clampWidth(width + message.by), drag } }
		}
	}
}

function clampWidth(width: number): number {
	return Math.min(560, Math.max(160, width))
}

export type RemovalMessage = { type: 'remove'; path: string }

// Deleting takes two clicks on the same item, since nothing brings a file back. The state
// is the item clicked once, and the output is the one to delete.
export const removal: Part<string | null, RemovalMessage, never, string> = {
	init: null,
	update: (armed, { path }) => (path === armed ? { state: null, output: path } : { state: path })
}

export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

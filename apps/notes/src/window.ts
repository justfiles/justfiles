// What one Notes window keeps to itself: the search, the name being typed and the folder
// picker. None of it is saved or visible to the agent. The words being edited are not here
// either: they belong to `buffer.ts`. The listing is passed to the view as it changes, so a
// message names the row or folder it was shown with and this never holds a copy.
import type { Part } from '@justfiles/app'
import { draftSurvives } from './notes.ts'

export type Destination = { path: string; create: boolean }

export type WindowState = {
	// The note list is docked beside the editor. Otherwise it drops down from the search.
	listOpen: boolean
	dropOpen: boolean
	query: string
	// The search field has the focus, which is when its keys move the highlight.
	searching: boolean
	// The highlighted row. Kept when the listing shrinks, so read it through `found`.
	row: number
	// The name being typed. `about` is where the words it names live: a note, the scratch, or
	// null when their note was deleted under them.
	draft: { value: string; about: string | null; problem: string | null } | null
	// That name is on its way. Until the answer there is no typing or sending another, so the
	// answer is always about the draft shown, if that is still there.
	naming: boolean
	// The folder picker of the note at `path`. `sent` while it waits for the move it asked for.
	picker: {
		path: string
		query: string
		row: number
		chosen: Destination | null
		sent: boolean
	} | null
	// A move is on its way, whether or not its picker is still there.
	moving: boolean
}

// The scratch as the place of some words. A note's path starts with a slash.
export const ON_SCRATCH = 'scratch'

// What the window asks the app to do. Clicks, keys and the tree's row menu share these.
export type Command =
	| { type: 'open' | 'remove' | 'mkdir'; path: string }
	// Without `dir` it goes where a new note goes: the selected folder, or beside the open note.
	| { type: 'create'; title: string; dir?: string }
	| { type: 'rename'; from: string; to: string }
	| { type: 'scratch' | 'journal' | 'keepMine' | 'useFile' }

// Where the caret lands in the editor. Without one it stays where it was.
export type Caret = 'start' | 'end'

export type WindowMessage =
	| { type: 'call'; command: Command }
	| { type: 'toggleList' }
	| { type: 'showList' }
	| { type: 'searching'; on: boolean }
	| { type: 'query'; value: string }
	| { type: 'row'; row: number }
	| { type: 'leaveSearch' }
	| { type: 'closeDrop' }
	// Another note or the scratch took the screen.
	| { type: 'shown' }
	// A note could not be created, so its name goes back to where it was typed.
	| { type: 'notCreated'; title: string }
	| { type: 'name'; value: string; about: string | null }
	// Keep the scratch: ask for a name, or take the one already typed.
	| { type: 'keep' }
	| { type: 'submitName' | 'cancelName'; caret: Caret }
	| { type: 'leaveName' }
	// The answer to a name. A failed one stays in its field, with the problem if it is the
	// name's own. `refocus` when nothing else has taken the focus meanwhile.
	| { type: 'named'; ok: boolean; problem?: string; refocus: boolean }
	// The words in the editor moved, and what was about them follows.
	| { type: 'followed'; from: string | null; to: string }
	// The editor holds what is at `path` now.
	| { type: 'held'; path: string | null }
	| { type: 'togglePicker'; path: string }
	| { type: 'closePicker'; refocus: boolean }
	| { type: 'folder'; value: string }
	| { type: 'folderRow'; row: number }
	| { type: 'choose'; to: Destination }
	| { type: 'move'; to: Destination }
	| { type: 'moved'; ok: boolean }

export type WindowEffect =
	| Command
	| { type: 'refresh' }
	| { type: 'listToggled'; open: boolean }
	| { type: 'edit'; caret?: Caret }
	| { type: 'focus'; name: string }
	// `keep` leaves a refused name in its field, with the reason.
	| { type: 'name'; name: string; keep: boolean }
	| { type: 'move'; path: string; to: Destination }

export const notesWindow: Part<WindowState, WindowMessage, WindowEffect> = {
	init: {
		listOpen: false,
		dropOpen: false,
		query: '',
		searching: false,
		row: 0,
		draft: null,
		naming: false,
		picker: null,
		moving: false
	},
	update(state, message) {
		const { listOpen, draft, naming, picker } = state
		const dropOpen = state.dropOpen || !listOpen
		switch (message.type) {
			case 'call':
				return { state, effect: message.command }
			case 'toggleList':
				return {
					state: { ...state, listOpen: !listOpen, dropOpen: false },
					effect: { type: 'listToggled', open: !listOpen }
				}
			case 'showList':
				return { state: { ...state, listOpen: true } }
			case 'searching':
				if (!message.on) return { state: { ...state, searching: false } }
				return {
					state: { ...state, searching: true, row: 0, dropOpen },
					effect: { type: 'refresh' }
				}
			case 'query':
				return { state: { ...state, query: message.value, row: 0, dropOpen } }
			case 'row':
				return { state: { ...state, row: message.row } }
			case 'leaveSearch':
				return { state: { ...state, dropOpen: false }, effect: { type: 'edit' } }
			case 'closeDrop':
				return { state: { ...state, dropOpen: false } }
			case 'shown':
				return { state: { ...state, dropOpen: false, query: '', draft: null } }
			case 'notCreated':
				// Only an empty field takes it: anything typed since is another search.
				return { state: { ...state, query: state.query || message.title } }
			case 'name': {
				if (naming) return { state }
				// The first keystroke settles which words this name is for.
				const about = draft ? draft.about : message.about
				return { state: { ...state, draft: { value: message.value, about, problem: null } } }
			}
			case 'keep': {
				if (naming) return { state }
				if (draft?.value.trim()) return sendName(state, draft.value, true)
				return {
					state: draft
						? state
						: { ...state, draft: { value: '', about: ON_SCRATCH, problem: null } },
					effect: { type: 'focus', name: 'new-name' }
				}
			}
			// An empty name is no name, so it cancels.
			case 'submitName':
			case 'cancelName':
				if (message.type === 'submitName' && draft?.value.trim())
					return naming ? { state } : sendName(state, draft.value, true)
				return {
					state: { ...state, draft: null },
					effect: { type: 'edit', caret: message.caret }
				}
			// Return and Escape leave the field as well, and have dealt with the draft already.
			case 'leaveName':
				return draft && !naming ? sendName(state, draft.value, false) : { state }
			case 'named': {
				const { ok, problem = null } = message
				return {
					state: { ...state, naming: false, draft: ok ? null : draft && { ...draft, problem } },
					effect: ok && message.refocus ? { type: 'edit', caret: 'start' } : undefined
				}
			}
			case 'followed': {
				const { from, to } = message
				return {
					state: {
						...state,
						draft: draft?.about === from ? { ...draft, about: to } : draft,
						picker: picker?.path === from ? { ...picker, path: to } : picker
					}
				}
			}
			case 'held': {
				const { path } = message
				const names = draft && draftSurvives(draft.about, path)
				const about = draft?.about === ON_SCRATCH ? ON_SCRATCH : path
				return {
					state: {
						...state,
						draft: names ? { ...draft, about } : null,
						picker: picker?.path === path ? picker : null
					}
				}
			}
			case 'togglePicker': {
				const { path } = message
				if (picker?.path === path) return { state: { ...state, picker: null } }
				return {
					state: { ...state, picker: { path, query: '', row: 0, chosen: null, sent: false } },
					effect: { type: 'refresh' }
				}
			}
			case 'closePicker':
				return { state: { ...state, picker: null }, effect: refocus(message.refocus) }
			// Another choice is new work, which the move sent before it must not close.
			case 'folder': {
				const edit = { query: message.value, row: 0, chosen: null, sent: false }
				return { state: { ...state, picker: picker && { ...picker, ...edit } } }
			}
			case 'folderRow':
				return { state: { ...state, picker: picker && { ...picker, row: message.row } } }
			case 'choose':
				return {
					state: { ...state, picker: picker && { ...picker, chosen: message.to, sent: false } }
				}
			case 'move':
				if (!picker || state.moving) return { state }
				return {
					state: { ...state, moving: true, picker: { ...picker, sent: true } },
					effect: { type: 'move', path: picker.path, to: message.to }
				}
			case 'moved': {
				const next = { ...state, moving: false }
				if (!picker?.sent) return { state: next }
				return {
					state: { ...next, picker: message.ok ? null : { ...picker, sent: false } },
					effect: refocus(message.ok)
				}
			}
		}
	}
}

const sendName = (state: WindowState, name: string, keep: boolean) => ({
	state: { ...state, naming: true },
	effect: { type: 'name', name, keep } as const
})

const refocus = (wanted: boolean) =>
	wanted ? ({ type: 'focus', name: 'move-button' } as const) : undefined

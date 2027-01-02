// The Notes window as data. gui.tsx draws its surfaces, which are the editor, the tree and
// the splitter, and adds what only a browser can do: focus, shortcuts, hover and file drops.
// The tree's row menu lives outside the window, so it is a view of its own (row-menu.ts).
import { button, field, stack, surface, text, type ViewNode } from '@justfiles/app/view'
import type { Entry } from './app.ts'
import { destinationKey, destinations, movePicker } from './move-picker.ts'
import { displayPath, illegalName } from './notes.ts'
import { ON_SCRATCH, type WindowMessage, type WindowState } from './window.ts'

type Region = ViewNode<WindowMessage>

export type Shown = {
	window: WindowState
	// The note the app says is open.
	openPath: string | null
	// What the editor holds: its name, or null on the scratch, and its address if it has one.
	name: string | null
	path: string | null
	conflict: boolean
	scratch: { text: string; ready: boolean }
	entries: readonly Entry[]
	// The notes the query finds, best first.
	matches: readonly Entry[]
	status: string | null
	mac: boolean
	now: number
}

export function screen(at: Shown): Region {
	const { listOpen, dropOpen } = at.window
	return stack(
		{ name: 'screen' },
		!listOpen && stack({ name: 'bar', axis: 'row' }, ...search(at)),
		at.status !== null && text(at.status, { name: 'status' }),
		at.conflict && conflict(at.path),
		stack(
			{ name: 'body', axis: 'row', align: 'stretch' },
			listOpen && pane(at),
			listOpen && surface({ name: 'splitter' }),
			stack(
				{ name: 'doc', grow: true },
				at.name !== null && title(at, at.name),
				at.name !== null && problem(at),
				// The same one for every note and the scratch.
				surface({ name: 'editor' }),
				at.name === null && scratchFoot(at)
			),
			!listOpen && dropOpen && results(at)
		)
	)
}

// The rows the keyboard walks: the matches, then the offer to create a note. The offer stays
// when something matches, since "Kyoto trip" matching must not keep "Kyoto" from being made.
// The listing is live, so the highlight is kept within it here.
export function found({ window: { query, row }, matches }: Pick<Shown, 'window' | 'matches'>) {
	const title = query.trim()
	const problem = title ? illegalName(title) : null
	const offer = title !== '' && problem === null
	const last = matches.length - (offer ? 0 : 1)
	const active = Math.min(row, last)
	return { title, problem, offer, last, active, note: matches[active] }
}

// Entering a row with the pointer highlights it, as the arrow keys do. The view has no hover,
// so the host names the row it found.
export function hover(at: Shown, name?: string, key?: string): WindowMessage | null {
	if (name === 'result') {
		const row = key === 'create' ? at.matches.length : at.matches.findIndex((n) => n.path === key)
		return row < 0 ? null : { type: 'row', row }
	}
	if (name !== 'folder' || !at.window.picker) return null
	const row = destinations(at.entries, at.window.picker.query).findIndex(
		(to) => destinationKey(to) === key
	)
	return row < 0 ? null : { type: 'folderRow', row }
}

const open = (path: string) => ({ type: 'call', command: { type: 'open', path } }) as const
const remove = (path: string) => ({ type: 'call', command: { type: 'remove', path } }) as const
const create = (title: string) => ({ type: 'call', command: { type: 'create', title } }) as const

// The list toggle and the search field, in the bar or at the top of the docked pane.
function search(at: Shown): Region[] {
	const { listOpen, query, searching } = at.window
	const { title, offer, last, active, note } = found(at)
	return [
		button(
			{
				name: 'toggle-list',
				pressed: listOpen,
				hint: listOpen ? 'Hide the note list' : 'Show the note list',
				press: { type: 'toggleList' }
			},
			'☰'
		),
		stack(
			{ name: 'search-box', grow: true },
			field({
				name: 'search',
				label: 'Search or create',
				placeholder: 'Search or create…',
				change: { type: 'query', value: query },
				focus: { type: 'searching', on: true },
				blur: { type: 'searching', on: false },
				// What a click on the highlighted row sends.
				submit: note ? open(note.path) : offer ? create(title) : undefined,
				keys: {
					ArrowDown: { type: 'row', row: Math.max(0, Math.min(active + 1, last)) },
					ArrowUp: { type: 'row', row: Math.max(0, active - 1) },
					// It never edits the query, so holding it past the last match leaves the text alone.
					Delete: note ? remove(note.path) : ({ type: 'row', row: Math.max(0, active) } as const),
					Escape: { type: 'leaveSearch' }
				}
			}),
			query === '' && !searching && text(at.mac ? '⌘O' : 'Ctrl+O', { name: 'search-key' })
		)
	]
}

// The scratch and the offer sit above the tree, which shows the matches but has no row for
// either.
function pane(at: Shown): Region {
	const offer = createRow(at)
	return stack(
		{ name: 'pane' },
		stack({ name: 'pane-head', axis: 'row' }, ...search(at)),
		stack({ name: 'pane-row' }, scratchRow(at)),
		offer && stack({ name: 'pane-row' }, offer),
		surface({ name: 'tree' })
	)
}

function results(at: Shown): Region {
	const { matches, window, openPath, now } = at
	const { active } = found(at)
	return stack(
		{ name: 'results' },
		scratchRow(at),
		...matches.map((note, row) =>
			button(
				{
					key: note.path,
					name: 'result',
					kind: 'plain',
					tone: window.searching && row === active ? 'accent' : undefined,
					current: note.path === openPath || undefined,
					press: open(note.path)
				},
				text(displayPath(note.path), { name: 'result-title', truncate: true }),
				text(relativeTime(note.mtime, now), { name: 'detail' })
			)
		),
		createRow(at) ??
			(matches.length === 0 &&
				text('No notes yet — type a name to make one', { key: 'empty', name: 'empty' }))
	)
}

// A name that cannot be used says why, where it was typed, instead of being repaired into
// another one.
function createRow(at: Shown): Region | null {
	const { title, problem, offer, active } = found(at)
	if (problem !== null)
		return text(`Cannot create “${title}” — ${problem}`, {
			key: 'problem',
			name: 'empty',
			tone: 'danger'
		})
	if (!offer) return null
	const creating = active === at.matches.length
	return button(
		{
			key: 'create',
			name: 'result',
			kind: 'plain',
			tone: at.window.searching && creating ? 'accent' : undefined,
			press: create(title)
		},
		text(`Create “${title}”`, { name: 'result-title', truncate: true }),
		creating && text('Return', { name: 'detail' })
	)
}

// The way back to the scratch, and what waits there. It is a place, not a match, so it stays
// whatever is typed and the arrow keys pass it by.
function scratchRow({ name, scratch, mac }: Shown): Region {
	const line = scratch.text.trim().split('\n', 1)[0]?.trim()
	return button(
		{
			key: 'scratch',
			name: 'scratch',
			kind: 'plain',
			hint: 'The scratch buffer — unfiled text that persists',
			current: name === null || undefined,
			press: { type: 'call', command: { type: 'scratch' } }
		},
		stack(
			{ name: 'result-title', axis: 'row', align: 'baseline' },
			'Scratch',
			text(line || 'empty', { name: 'scratch-preview' })
		),
		text(mac ? '⌘J' : 'Ctrl+J', { name: 'detail' })
	)
}

// Not a status, which clears itself: nothing is saved until this is answered.
function conflict(path: string | null): Region {
	return stack(
		{ name: 'conflict', role: 'alert', axis: 'row' },
		text(`${path ? displayPath(path) : 'This note'} changed on disk while you were editing it.`),
		button(
			{ name: 'keep-mine', press: { type: 'call', command: { type: 'keepMine' } } },
			'Keep mine'
		),
		button(
			{ name: 'use-file', press: { type: 'call', command: { type: 'useFile' } } },
			'Use the file'
		)
	)
}

const PROBLEM = 'notes-title-error'

function problem({ window: { draft } }: Shown): Region | null {
	return draft?.problem ? text(draft.problem, { name: 'problem', anchor: PROBLEM }) : null
}

// What a name field shows beside the name: a refusal, and a lock while the name is on its way.
const nameField = ({ window: { draft, naming } }: Shown) => ({
	readOnly: naming,
	...(draft?.problem ? { invalid: true, describedBy: PROBLEM } : {})
})

// A note's name is its file name, never a line of the file.
function title(at: Shown, name: string): Region {
	const { window, path, entries } = at
	return stack(
		{ name: 'title-row', axis: 'row' },
		field({
			name: 'title',
			label: 'Note name',
			placeholder: 'Untitled',
			...nameField(at),
			change: { type: 'name', value: window.draft?.value ?? name, about: path },
			submit: { type: 'submitName', caret: 'start' },
			blur: { type: 'leaveName' },
			keys: { Escape: { type: 'cancelName', caret: 'start' } }
		}),
		path !== null && movePicker(window, path, entries)
	)
}

// The scratch has no name to show, so it asks for one here at the moment of keeping. Leaving
// this field takes nothing: the name waits.
function scratchFoot(at: Shown): Region {
	const { window, scratch, mac } = at
	const disabled = !scratch.ready || scratch.text.trim() === ''
	return stack(
		{ name: 'scratch-foot', axis: 'row' },
		window.draft
			? stack(
					{ key: 'naming', name: 'scratch-name', axis: 'row', grow: true },
					field({
						name: 'new-name',
						label: 'Name for the new note',
						placeholder: 'Name it, then Return — Esc to cancel',
						grow: true,
						...nameField(at),
						change: { type: 'name', value: window.draft.value, about: ON_SCRATCH },
						submit: { type: 'submitName', caret: 'end' },
						keys: { Escape: { type: 'cancelName', caret: 'end' } }
					}),
					button(
						{
							name: 'save',
							disabled: window.naming,
							press: { type: 'submitName', caret: 'end' }
						},
						'Save'
					)
				)
			: text('Scratch — not filed anywhere', { key: 'note' }),
		!window.draft &&
			stack(
				{ name: 'scratch-acts', axis: 'row' },
				button(
					{
						name: 'save-as',
						disabled: disabled || window.naming,
						hint: `Keep this as a note under a name you choose (${mac ? '⌘S' : 'Ctrl+S'})`,
						press: { type: 'keep' }
					},
					'Save as note…'
				),
				button(
					{
						name: 'journal',
						disabled,
						hint: 'Append this to the day’s note instead of naming it',
						press: { type: 'call', command: { type: 'journal' } }
					},
					'Keep in today’s note'
				)
			),
		problem(at)
	)
}

function relativeTime(mtimeNs: number, now: number): string {
	const diff = now - mtimeNs / 1e6
	if (!Number.isFinite(diff)) return ''
	const mins = Math.round(diff / 60000)
	if (mins < 1) return 'now'
	if (mins < 60) return `${mins}m`
	const hours = Math.round(mins / 60)
	if (hours < 24) return `${hours}h`
	return `${Math.round(hours / 24)}d`
}

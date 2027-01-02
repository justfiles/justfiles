// The button beside a note's name and the dialog it opens, which moves the note to a folder
// that exists or to one typed there.
import { button, field, stack, surface, text, type ViewNode } from '@justfiles/app/view'
import type { Entry } from './app.ts'
import { isCanonicalPath, joinPath, noteTitle, parentDir } from './notes.ts'
import type { Destination, WindowMessage, WindowState } from './window.ts'

export function folderPathInput(input: string): string | null {
	const trimmed = input.trim().replace(/^\/+|\/+$/g, '')
	if (!trimmed) return null
	const path = `/${trimmed}`
	return isCanonicalPath(path) ? path : null
}

const folderLabel = (path: string) => (path === '/' ? 'Top level' : path.slice(1))

export const destinationKey = ({ create, path }: Destination) =>
	`${create ? 'create' : 'folder'}:${path}`

// The folders that match, then the typed one when there is no such folder yet.
export function destinations(entries: readonly Entry[], query: string): Destination[] {
	const folders = entries
		.filter((entry) => entry.type === 'dir')
		.map((entry) => entry.path)
		.sort((a, b) => a.localeCompare(b))
	folders.unshift('/')
	const needle = query.trim().replace(/^\/+/, '').toLocaleLowerCase()
	const found = folders
		.filter((path) => !needle || folderLabel(path).toLocaleLowerCase().includes(needle))
		.slice(0, 8)
		.map((path) => ({ path, create: false }))
	const typed = folderPathInput(query)
	if (typed && !folders.includes(typed)) found.push({ path: typed, create: true })
	return found
}

const PICKER = 'notes-move-picker'

export function movePicker(
	window: WindowState,
	path: string,
	entries: readonly Entry[]
): ViewNode<WindowMessage> {
	const picker = window.picker?.path === path ? window.picker : null
	return stack(
		{ name: 'move' },
		button(
			{
				name: 'move-button',
				kind: 'plain',
				hint: 'Move to folder',
				label: `Move ${noteTitle(path)} to another folder`,
				expanded: picker !== null,
				controls: picker ? PICKER : undefined,
				press: { type: 'togglePicker', path }
			},
			surface({ name: 'move-icon' })
		),
		picker && dialog(picker, window.moving, entries)
	)
}

function dialog(
	{ path, query, row, chosen }: NonNullable<WindowState['picker']>,
	moving: boolean,
	entries: readonly Entry[]
): ViewNode<WindowMessage> {
	const here = parentDir(path)
	const found = destinations(entries, query)
	const last = found.length - 1
	const active = Math.min(row, last)
	// Nothing moves to the folder it is in.
	const move = (to: Destination | null | undefined) =>
		to && to.path !== here ? ({ type: 'move', to } as const) : undefined
	const cancel = { type: 'closePicker', refocus: true } as const
	return stack(
		{
			name: 'move-picker',
			anchor: PICKER,
			role: 'dialog',
			label: 'Move note to folder',
			keys: { Escape: cancel }
		},
		text(`Move “${noteTitle(path)}”`, { name: 'move-title', strong: true }),
		field({
			name: 'move-search',
			label: 'Destination folder',
			placeholder: 'Search folders or type a new path…',
			autofocus: true,
			change: { type: 'folder', value: query },
			submit: move(found[active]),
			keys: {
				ArrowDown: { type: 'folderRow', row: Math.max(0, Math.min(active + 1, last)) },
				ArrowUp: { type: 'folderRow', row: Math.max(0, active - 1) }
			}
		}),
		stack(
			{ name: 'move-options' },
			...found.map((to, index) =>
				button(
					{
						key: destinationKey(to),
						name: 'folder',
						kind: 'plain',
						tone: index === active ? 'accent' : undefined,
						pressed: chosen?.path === to.path,
						press: { type: 'choose', to }
					},
					text(to.create ? `Create “${folderLabel(to.path)}”` : folderLabel(to.path), {
						truncate: true
					}),
					to.path === here && text('Current', { name: 'detail' })
				)
			),
			found.length === 0 &&
				text('No matching folder — type a new path', { key: 'empty', name: 'move-hint' })
		),
		text(outcome(chosen, path, entries), { name: 'move-hint', truncate: true }),
		stack(
			{ name: 'move-actions', axis: 'row', justify: 'end' },
			button({ name: 'cancel', press: cancel }, 'Cancel'),
			button(
				{
					name: 'move-submit',
					disabled: !move(chosen) || moving,
					press: { type: 'move', to: chosen ?? { path: here, create: false } }
				},
				chosen?.create ? 'Create and move' : 'Move'
			)
		)
	)
}

// Where the note would end up.
function outcome(chosen: Destination | null, path: string, entries: readonly Entry[]): string {
	if (!chosen) return 'Choose a destination folder'
	if (chosen.path === parentDir(path)) return 'Already in this folder'
	const target = joinPath(chosen.path, path.slice(path.lastIndexOf('/') + 1))
	return entries.some((entry) => entry.type === 'file' && entry.path === target)
		? 'A note with this name exists — a number will be added'
		: target
}

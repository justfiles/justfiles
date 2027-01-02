// The menu of one row in the tree. What needs a name or a confirmation is asked for in the
// menu itself, because the sandboxed frame has no `prompt()` and no `confirm()`.
import type { Part } from '@justfiles/app'
import { button, field, stack, text, type ViewNode } from '@justfiles/app/view'
import { joinPath, parentDir } from './notes.ts'
import type { Command } from './window.ts'

export type Row = { path: string; name: string; folder: boolean }

type Ask = 'note' | 'folder' | 'rename'

// The choices, the question before a deletion, or a name being typed.
export type RowMenu = 'choices' | 'delete' | { ask: Ask; name: string }

export type RowMenuMessage =
	| { type: 'show'; menu: RowMenu }
	| { type: 'name'; value: string }
	// Closes the menu too.
	| { type: 'call'; command: Command }

export const rowMenu: Part<RowMenu, RowMenuMessage> = {
	init: 'choices',
	update(state, message) {
		if (message.type === 'show') return { state: message.menu }
		if (message.type === 'name' && typeof state === 'object')
			return { state: { ...state, name: message.value } }
		return { state }
	}
}

const back = { type: 'show', menu: 'choices' } as const

export function rowMenuView(menu: RowMenu, row: Row): ViewNode<RowMenuMessage> {
	if (menu === 'choices') return choices(row)
	if (menu === 'delete') {
		const what = row.folder ? 'folder and contents' : 'note'
		return stack(
			{ name: 'row-menu' },
			text(`Delete ${what} “${row.name}”?`, { name: 'menu-note' }),
			button(
				{
					name: 'confirm-delete',
					kind: 'plain',
					tone: 'danger',
					press: { type: 'call', command: { type: 'remove', path: row.path } }
				},
				'Delete'
			),
			button({ name: 'cancel', kind: 'plain', press: back }, 'Cancel')
		)
	}
	const name = menu.name.trim()
	const label = { note: 'New note', folder: 'New folder', rename: 'Rename to' }[menu.ask]
	// An empty name is no name, so it goes back.
	const submit = name ? ({ type: 'call', command: command(menu.ask, row, name) } as const) : back
	return stack(
		{ name: 'row-menu' },
		text(label, { name: 'menu-note' }),
		field({
			name: 'menu-name',
			label,
			placeholder: 'Name',
			autofocus: true,
			change: { type: 'name', value: menu.name },
			submit,
			keys: { Escape: back }
		}),
		button({ name: 'ok', kind: 'plain', press: submit }, 'OK')
	)
}

function choices(row: Row): ViewNode<RowMenuMessage> {
	const here = row.folder ? ' here' : ''
	const item = (name: string, label: string, menu: RowMenu, tone?: 'danger') =>
		button({ name, kind: 'plain', role: 'menuitem', tone, press: { type: 'show', menu } }, label)
	return stack(
		{ name: 'row-menu', role: 'menu', label: row.name },
		item('new-note', `New note${here}`, { ask: 'note', name: '' }),
		item('new-folder', `New folder${here}`, { ask: 'folder', name: '' }),
		item('rename', 'Rename…', { ask: 'rename', name: row.name }),
		item('delete', 'Delete…', 'delete', 'danger')
	)
}

function command(ask: Ask, { path, folder }: Row, name: string): Command {
	// A new child of a folder, or a new sibling of a note.
	const dir = folder ? path : parentDir(path)
	if (ask === 'note') return { type: 'create', dir, title: name }
	if (ask === 'folder') return { type: 'mkdir', path: joinPath(dir, name) }
	// Only the name changes. The app keeps a note's extension when the new one has none.
	return { type: 'rename', from: path, to: joinPath(parentDir(path), name) }
}

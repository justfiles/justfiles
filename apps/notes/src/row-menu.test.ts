import { find } from '@justfiles/app/view'
import { expect, test } from 'vitest'
import { type Row, type RowMenuMessage, rowMenu, rowMenuView } from './row-menu.ts'
import type { Command } from './window.ts'

const folder: Row = { path: '/Trips', name: 'Trips', folder: true }
const note: Row = { path: '/Trips/Kyoto.md', name: 'Kyoto.md', folder: false }

function open(row: Row) {
	let menu = rowMenu.init
	const called: Command[] = []
	const send = (message: RowMenuMessage) => {
		if (message.type === 'call') called.push(message.command)
		menu = rowMenu.update(menu, message).state
	}
	const get = (name: string) => find(rowMenuView(menu, row), { name })
	const field = () => {
		const found = get('menu-name')
		if (found?.type !== 'field') throw new Error('Nothing asks for a name')
		return found
	}
	return {
		called,
		get,
		field,
		tree: () => rowMenuView(menu, row),
		press(name: string) {
			const found = get(name)
			if (found?.type !== 'button') throw new Error(`No button ${name}`)
			send(found.press)
		},
		type: (value: string) => send({ ...field().change, value } as RowMenuMessage),
		enter: () => send(field().submit as RowMenuMessage),
		escape: () => send(field().keys?.Escape as RowMenuMessage)
	}
}

test('a new note or folder goes inside a folder, and beside a note', () => {
	for (const row of [folder, note]) {
		const w = open(row)
		w.press('new-note')
		w.type(' Nara ')
		w.enter()
		expect(w.called).toEqual([{ type: 'create', dir: '/Trips', title: 'Nara' }])
		w.escape()
		w.press('new-folder')
		w.type('2026')
		w.press('ok')
		expect(w.called.at(-1)).toEqual({ type: 'mkdir', path: '/Trips/2026' })
	}
})

test('a rename starts from the name and stays in the folder', () => {
	const w = open(note)
	w.press('rename')
	expect(w.field()).toMatchObject({ autofocus: true, change: { value: 'Kyoto.md' } })
	w.type('Nara')
	w.enter()
	expect(w.called).toEqual([{ type: 'rename', from: '/Trips/Kyoto.md', to: '/Trips/Nara' }])
})

test('an empty name and Escape go back to the choices, and forget what was typed', () => {
	const w = open(folder)
	for (const leave of [w.enter, () => w.press('ok'), w.escape]) {
		w.press('new-note')
		w.type(leave === w.escape ? 'Nara' : ' ')
		leave()
		expect(w.get('new-note')).not.toBeNull()
		w.press('new-note')
		expect(w.field().change.value).toBe('')
		w.escape()
	}
	expect(w.called).toEqual([])
})

test('a deletion is asked about first', () => {
	const w = open(folder)
	w.press('delete')
	expect(w.called).toEqual([])
	expect(w.get('menu-note')).toMatchObject({ value: 'Delete folder and contents “Trips”?' })
	w.press('cancel')
	expect(w.get('confirm-delete')).toBeNull()
	w.press('delete')
	w.press('confirm-delete')
	expect(w.called).toEqual([{ type: 'remove', path: '/Trips' }])
})

test('the menu is plain data in every state', () => {
	const w = open(folder)
	for (const next of ['delete', 'cancel', 'rename']) {
		w.press(next)
		expect(JSON.parse(JSON.stringify(w.tree()))).toEqual(w.tree())
	}
})

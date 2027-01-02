// The whole window as data: each control is found in the tree and its message is fed back to
// a window, as the keys are through `keyMessage`.
import type { Client } from '@justfiles/app'
import { find, type ViewNode } from '@justfiles/app/view'
import { expect, test } from 'vitest'
import { type CrosswordApp, type CrosswordState, initialState } from './app.ts'
import { type Cell, findSlots } from './puzzle.ts'
import { screen } from './view.ts'
import { keyMessage, openWindow, type WindowMessage } from './window.ts'

type Node = ViewNode<WindowMessage>
type By = Parameters<typeof find>[1]

// CABLE runs across the middle, ABATE down through its A, and SOE down the right through its E.
const GRID = ['#A##S', '#B##O', 'CABLE', '#T###', '#E###']

const playing = (over: Partial<CrosswordState> = {}, grid = GRID): CrosswordState => {
	const slots = findSlots(grid.map((row) => row.split('')))
	const entries = Object.fromEntries(
		slots.map(({ id, pattern }) => [id, { slotId: id, answer: pattern, clue: `Clue ${id}` }])
	)
	return {
		...initialState,
		phase: 'playing',
		theme: 'ropes',
		puzzle: { theme: 'ropes', grid, slots, entries },
		...over
	}
}

function open(state: CrosswordState | null) {
	const sent: unknown[] = []
	const replies: ((error?: Error) => void)[] = []
	const client = new Proxy({} as Client<CrosswordApp>, {
		get: (_target, type: string) => (params: unknown) => {
			sent.push([type, params])
			return new Promise<void>((resolve, reject) =>
				replies.push((error) => (error ? reject(error) : resolve()))
			)
		}
	})
	const local = openWindow(client)
	local.send({ type: 'app', state })
	const tree = () => screen(local.state)
	const get = (by: By) => {
		const found = find(tree(), by)
		if (!found) throw new Error(`Nothing is ${JSON.stringify(by)}`)
		return found
	}
	const button = (by: By) => {
		const found = get(by)
		if (found.type !== 'button') throw new Error(`${JSON.stringify(by)} is a ${found.type}`)
		return found
	}
	return {
		local,
		sent,
		tree,
		get,
		button,
		has: (by: By) => find(tree(), by) !== null,
		// A pushed state is another object every time.
		push: (next: CrosswordState) => local.send({ type: 'app', state: structuredClone(next) }),
		press(by: By) {
			const { disabled, press } = button(by)
			expect(disabled).toBeFalsy()
			local.send(press)
		},
		type(value: string) {
			const theme = get({ name: 'theme' })
			if (theme.type !== 'field') throw new Error('No theme field')
			local.send({ ...theme.change, value } as WindowMessage)
		},
		keys(...keys: string[]) {
			for (const key of keys) {
				const message = keyMessage(local.state, key)
				if (message) local.send(message)
			}
		},
		async reply(index: number, error?: Error) {
			replies[index]?.(error)
			await new Promise((resolve) => setTimeout(resolve))
		},
		get at() {
			return [local.state.selected, local.state.direction]
		}
	}
}

function nodes(node: Node): Node[] {
	const children = 'children' in node ? node.children : []
	return [node, ...children.flatMap((child) => (child ? nodes(child) : []))]
}

const words = (node: Node) =>
	nodes(node).flatMap((each) => (each.type === 'text' ? [each.value] : []))
// The keys of the buttons with this name, all of them or those in one state.
const keyed = (node: Node, name: string, state: { current?: boolean; tone?: string } = {}) =>
	nodes(node).flatMap((each) =>
		each.type === 'button' &&
		each.name === name &&
		(state.current === undefined || each.current === state.current) &&
		(state.tone === undefined || each.tone === state.tone)
			? [each.key]
			: []
	)

test('every screen is JSON, with one key per sibling, and shows a failure', () => {
	const states = [
		null,
		{ ...initialState, phase: 'awaiting-seeds', theme: 'ropes' } as const,
		playing({ phase: 'awaiting-fill', briefing: 'Step 2' }),
		playing({ userGrid: { '0,1': 'A' }, revealed: ['0,1'], wrong: ['1,1'] }),
		playing({ phase: 'solved' })
	]
	for (const state of states) {
		const w = open(state)
		w.local.send({ type: 'failed', error: 'offline' })
		const tree = w.tree()
		const copy = JSON.parse(JSON.stringify(tree)) as Node
		expect(copy).toEqual(tree)
		expect(words(copy)).toContain('offline')
		for (const node of nodes(tree)) {
			const keys = 'children' in node ? node.children.flatMap((child) => child?.key ?? []) : []
			expect(new Set(keys).size).toBe(keys.length)
		}
	}
})

test('setup needs a theme, sends it as typed, and keeps a failure until the next start', async () => {
	const w = open(null)
	expect(w.button({ name: 'start' }).disabled).toBe(true)
	w.type('  ')
	expect(w.button({ name: 'start' }).disabled).toBe(true)
	w.type('jazz ')
	w.push(initialState)
	expect(w.get({ name: 'theme' })).toMatchObject({ change: { value: 'jazz ' } })
	w.press({ name: 'start' })
	expect(w.sent).toEqual([['start', { theme: 'jazz ' }]])
	await w.reply(0, new Error('offline'))
	expect(w.get({ name: 'error' })).toMatchObject({ value: 'offline', tone: 'danger' })
	w.press({ name: 'start' })
	expect(w.has({ name: 'error' })).toBe(false)
	// Letters typed into the form are the field's own.
	expect(keyMessage(w.local.state, 'a')).toBeUndefined()
})

test('both waiting phases say what the agent owes, then the board replaces them', () => {
	const w = open({ ...initialState, phase: 'awaiting-seeds', theme: 'ropes' })
	expect(w.get({ name: 'standby' })).toMatchObject({
		value: 'Theme "ropes". Waiting for the agent to submit seed words…'
	})
	expect(w.has({ name: 'briefing' })).toBe(false)

	w.push(playing({ phase: 'awaiting-fill', briefing: 'Step 2\n  A1 across CABLE' }))
	expect(w.get({ name: 'standby' })).toMatchObject({
		value: 'Theme "ropes". Waiting for the agent to write clues for 3 slot(s)…'
	})
	expect(w.get({ name: 'briefing' })).toMatchObject({ value: 'Step 2\n  A1 across CABLE' })
	expect(w.has({ name: 'grid' })).toBe(false)
	expect(keyMessage(w.local.state, 'Tab')).toBeUndefined()

	w.push(playing())
	expect(w.has({ name: 'standby' })).toBe(false)
	expect(w.at).toEqual(['0,1', 'across'])
})

test('the grid keys a button per letter, leaves blocks inert and numbers the words', () => {
	const w = open(playing())
	expect(keyed(w.tree(), 'cell')).toEqual('0,1 0,4 1,1 1,4 2,0 2,1 2,2 2,3 2,4 3,1 4,1'.split(' '))
	expect(w.get({ key: '0,0' })).toMatchObject({ type: 'stack', name: 'block', children: [] })
	expect(w.get({ name: 'cell', key: '0,1' })).toMatchObject({ label: 'Row 1, column 2, empty' })
	// The numbers alone: the answers stay in the app.
	expect(words(w.get({ name: 'grid' }))).toEqual(['1', '2', '3'])
	expect(words(w.get({ name: 'clues' }))).toEqual(
		'Across|3|Clue A1|Down|1|Clue D1|2|Clue D2'.split('|')
	)
})

test('a cell click selects, turns at a crossing, and takes the only word of its cell', () => {
	const w = open(playing())
	const click = (key: Cell) => {
		w.press({ name: 'cell', key })
		return w.at
	}
	expect(click('2,1')).toEqual(['2,1', 'across'])
	expect(keyed(w.tree(), 'cell', { tone: 'accent' })).toEqual(['2,0', '2,2', '2,3', '2,4'])
	expect(keyed(w.tree(), 'clue', { current: true })).toEqual(['A1'])
	expect(click('2,1')).toEqual(['2,1', 'down'])
	expect(keyed(w.tree(), 'cell', { tone: 'accent' })).toEqual(['0,1', '1,1', '3,1', '4,1'])
	expect(keyed(w.tree(), 'clue', { current: true })).toEqual(['D1'])
	// Only CABLE runs here, and there is nothing to turn to.
	expect(click('2,2')).toEqual(['2,2', 'across'])
	expect(click('2,2')).toEqual(['2,2', 'across'])
	expect(click('3,1')).toEqual(['3,1', 'down'])
	expect(keyed(w.tree(), 'cell', { current: true })).toEqual(['3,1'])

	w.press({ name: 'clue', key: 'A1' })
	expect(w.at).toEqual(['2,0', 'across'])
})

test('arrows jump blocks, stop at the edge and read along a word that runs their way', () => {
	const w = open(playing())
	const after = (...keys: string[]) => {
		w.keys(...keys)
		return w.at
	}
	expect(after('ArrowRight')).toEqual(['0,4', 'across'])
	expect(after('ArrowRight')).toEqual(['0,4', 'across'])
	expect(after('ArrowUp')).toEqual(['0,4', 'across'])
	expect(after('ArrowDown')).toEqual(['1,4', 'down'])
	expect(after('ArrowDown', 'ArrowLeft')).toEqual(['2,3', 'across'])
	expect(after('ArrowLeft', 'ArrowLeft', 'Tab')).toEqual(['2,1', 'down'])
	expect(after(' ')).toEqual(['2,1', 'across'])
	expect(after('ArrowLeft', 'Tab')).toEqual(['2,0', 'across'])
	expect(w.sent).toEqual([])
	expect(keyMessage(w.local.state, 'Enter')).toBeUndefined()
	expect(keyMessage(w.local.state, '1')).toBeUndefined()
})

test('typing fills and advances to the end of the word; erasing clears, then retreats', () => {
	const w = open(playing())
	w.press({ name: 'clue', key: 'D2' })
	w.keys('s', 'O')
	expect(w.sent).toEqual([
		['enter', { row: 0, col: 4, letter: 'S' }],
		['enter', { row: 1, col: 4, letter: 'O' }]
	])
	expect(w.at).toEqual(['2,4', 'down'])
	w.keys('x')
	expect(w.at).toEqual(['2,4', 'down'])

	w.push(playing({ userGrid: { '0,4': 'S', '1,4': 'O', '2,4': 'X' }, revealed: ['1,4'] }))
	w.keys('Backspace')
	expect(w.sent.slice(3)).toEqual([['enter', { row: 2, col: 4, letter: '' }]])
	expect(w.at).toEqual(['2,4', 'down'])
	w.push(playing({ userGrid: { '0,4': 'S', '1,4': 'O' }, revealed: ['1,4'] }))
	// A revealed letter is passed over in both directions and never sent.
	w.keys('Backspace', 'Backspace')
	expect(w.at).toEqual(['0,4', 'down'])
	w.keys('ArrowDown', 'z')
	expect(w.at).toEqual(['2,4', 'down'])
	expect(w.sent).toHaveLength(4)
})

test('reveal and check name their cells, and the grid shows what came back', () => {
	const w = open(playing())
	// The first cell opens reading across, where it has no word.
	expect(w.button({ key: 'Reveal word' }).disabled).toBe(true)
	w.press({ name: 'clue', key: 'D2' })
	for (const key of ['Reveal letter', 'Reveal word', 'Check letter', 'Check puzzle'])
		w.press({ name: 'tool', key })
	expect(w.sent).toEqual([
		['reveal', { cells: ['0,4'] }],
		['reveal', { cells: ['0,4', '1,4', '2,4'] }],
		['check', { cells: ['0,4'] }],
		['check', { cells: keyed(w.tree(), 'cell') }]
	])
	w.push(
		playing({
			userGrid: { '0,4': 'S', '1,4': 'Q', '2,4': 'E' },
			revealed: ['0,4', '1,4'],
			wrong: ['1,4', '2,0']
		})
	)
	const letter = (key: Cell) => find(w.get({ name: 'cell', key }), { name: 'letter' })
	expect(letter('0,4')).toMatchObject({ value: 'S', tone: 'accent' })
	expect(letter('1,4')).toMatchObject({ value: 'Q', tone: 'danger' })
	expect(letter('2,4')?.tone).toBeUndefined()
	expect(letter('2,0')).toBeNull()
})

test('a pushed puzzle redraws clues and grid, and the selection stays on a letter', () => {
	const w = open(playing())
	w.press({ name: 'clue', key: 'A1' })
	const same = structuredClone(playing())
	if (same.puzzle?.entries.A1) same.puzzle.entries.A1.clue = 'Thick rope'
	w.push(same)
	expect(w.at).toEqual(['2,0', 'across'])
	expect(words(w.get({ name: 'clue', key: 'A1' }))).toEqual(['3', 'Thick rope'])

	// The same first cell, and a block where the selection was.
	w.push(playing({}, ['#AS##', '#T###', '#####', '#####', '#####']))
	expect(w.at).toEqual(['0,1', 'across'])
	expect(keyed(w.tree(), 'cell')).toEqual(['0,1', '0,2', '1,1'])
	w.keys('Tab')
	w.push(playing({}, ['##AS#', '##T##', '#####', '#####', '#####']))
	expect(w.at).toEqual(['0,2', 'down'])

	w.push(initialState)
	expect(w.local.state.selected).toBeNull()
	w.push(playing())
	expect(w.at).toEqual(['0,1', 'across'])
})

test('a solved board drops its tools and keys but still follows clicks', () => {
	const w = open(playing({ phase: 'solved' }))
	expect(words(w.get({ name: 'solved' }))).toEqual(['Solved.'])
	expect(w.has({ name: 'tool' })).toBe(false)
	expect(keyMessage(w.local.state, 'a')).toBeUndefined()
	w.press({ name: 'cell', key: '2,1' })
	w.press({ name: 'cell', key: '2,1' })
	expect(w.at).toEqual(['2,1', 'down'])
})

test('a failed letter shows beside the board, and a reply after disposal is dropped', async () => {
	const w = open(playing())
	w.keys('a')
	await w.reply(0, new Error('offline'))
	expect(words(w.get({ name: 'error' }))).toEqual(['offline'])
	expect(w.has({ name: 'game' })).toBe(true)
	w.keys('b')
	expect(w.has({ name: 'error' })).toBe(false)
	w.local.dispose()
	await w.reply(1, new Error('too late'))
	expect(w.local.state.error).toBeNull()
})

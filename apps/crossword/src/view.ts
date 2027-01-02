// Crossword's whole window as data: the setup form, the wait for the agent, and the board
// with its clues.
import { button, field, stack, text, type ViewNode } from '@justfiles/app/view'
import type { Puzzle } from './app.ts'
import { type Cell, cellKey, type Direction } from './puzzle.ts'
import {
	activeSlot,
	board,
	type CrosswordWindow,
	playCells,
	slotCells,
	type WindowMessage
} from './window.ts'

type Node = ViewNode<WindowMessage>

export function screen(state: CrosswordWindow): Node {
	const { app } = state
	const error = state.error ? text(state.error, { name: 'error', tone: 'danger' }) : null
	const puzzle = board(app)
	if (puzzle) return stack({ name: 'crossword' }, game(state, puzzle), error)
	return stack({ name: 'crossword' }, app.phase === 'idle' ? setup(state, error) : wait(app, error))
}

type Child = ReturnType<typeof text> | null

function setup({ app, theme: draft }: CrosswordWindow, error: Child): Node {
	const theme = draft ?? app.theme
	return stack(
		{ name: 'setup' },
		text('Crossword', { name: 'title', heading: 1 }),
		text('Pick a theme. The agent fills the grid; you solve it.', { name: 'subtitle' }),
		field({
			name: 'theme',
			label: 'Theme',
			placeholder: 'e.g. space, harry potter, jazz',
			change: { type: 'theme', value: theme }
		}),
		button(
			{
				name: 'start',
				kind: 'primary',
				disabled: !theme.trim(),
				press: { type: 'call', action: { type: 'start', params: { theme } } }
			},
			'Start'
		),
		error
	)
}

function wait({ phase, theme, puzzle, briefing }: CrosswordWindow['app'], error: Child): Node {
	const standby =
		phase === 'awaiting-fill' && puzzle
			? `Theme "${puzzle.theme}". Waiting for the agent to write clues for ${puzzle.slots.length} slot(s)…`
			: `Theme "${theme}". Waiting for the agent to submit seed words…`
	return stack(
		{ name: 'waiting' },
		text(standby, { name: 'standby' }),
		briefing ? text(briefing, { name: 'briefing' }) : null,
		error
	)
}

function game(state: CrosswordWindow, puzzle: Puzzle): Node {
	const { app, selected } = state
	const slot = activeSlot(state)
	const word = slot ? slotCells(slot) : []
	const letter = selected ? [selected] : []
	const numbers = cellNumbers(puzzle.grid)

	const cell = (key: Cell, row: number, col: number): Node => {
		const value = app.userGrid[key]
		const tone = app.wrong.includes(key)
			? 'danger'
			: app.revealed.includes(key)
				? 'accent'
				: undefined
		const current = key === selected
		return button(
			{
				key,
				name: 'cell',
				label: `Row ${row + 1}, column ${col + 1}, ${value || 'empty'}`,
				kind: 'plain',
				grow: true,
				current,
				// The rest of the word being typed.
				tone: !current && word.includes(key) ? 'accent' : undefined,
				press: { type: 'press', cell: key }
			},
			numbers[key] ? text(String(numbers[key]), { name: 'number' }) : null,
			value ? text(value, { name: 'letter', tone }) : null
		)
	}

	const clues = (direction: Direction, title: string): Node =>
		stack(
			{ key: direction },
			text(title, { heading: 2 }),
			stack(
				{ name: 'clue-list', role: 'list' },
				...puzzle.slots
					.filter((each) => each.direction === direction)
					.map(({ id, row, col }) => {
						const start = cellKey(row, col)
						return stack(
							{ key: id, role: 'listitem' },
							button(
								{
									key: id,
									name: 'clue',
									kind: 'plain',
									current: id === slot?.id,
									press: { type: 'clue', cell: start, direction }
								},
								text(String(numbers[start] ?? id), { name: 'clue-number' }),
								text(puzzle.entries[id]?.clue ?? '')
							)
						)
					})
			)
		)

	return stack(
		{ name: 'game' },
		stack(
			{ name: 'board' },
			text(puzzle.theme, { heading: 1 }),
			stack(
				{ name: 'grid' },
				...puzzle.grid.map((row, r) =>
					stack(
						{ key: String(r), name: 'row', axis: 'row', align: 'stretch', grow: true },
						...[...row].map((ch, c) => {
							const key = cellKey(r, c)
							return ch === '#' ? stack({ key, name: 'block', grow: true }) : cell(key, r, c)
						})
					)
				)
			),
			app.phase === 'solved'
				? stack({ key: 'solved', name: 'solved' }, text('Solved.', { heading: 2 }))
				: stack(
						{ key: 'tools', name: 'tools', axis: 'row', gap: 'medium' },
						tool('Reveal letter', 'reveal', letter),
						tool('Reveal word', 'reveal', word),
						tool('Check letter', 'check', letter),
						tool('Check puzzle', 'check', playCells(puzzle))
					)
		),
		stack({ name: 'clues' }, clues('across', 'Across'), clues('down', 'Down'))
	)
}

function tool(label: string, type: 'reveal' | 'check', cells: Cell[]): Node {
	return button(
		{
			key: label,
			name: 'tool',
			disabled: !cells.length,
			press: { type: 'call', action: { type, params: { cells } } }
		},
		label
	)
}

// Each cell that starts a word takes the next number, in reading order.
function cellNumbers(grid: string[]): Record<Cell, number> {
	const numbers: Record<Cell, number> = {}
	const open = (r: number, c: number) => (grid[r]?.[c] ?? '#') !== '#'
	let next = 1
	grid.forEach((row, r) => {
		for (let c = 0; c < row.length; c++) {
			if (!open(r, c)) continue
			const across = !open(r, c - 1) && open(r, c + 1)
			const down = !open(r - 1, c) && open(r + 1, c)
			if (across || down) numbers[cellKey(r, c)] = next++
		}
	})
	return numbers
}

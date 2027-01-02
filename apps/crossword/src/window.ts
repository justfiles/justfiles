// What one Crossword window keeps to itself: the theme being typed, the selected cell, the
// direction it reads in, and the last failure. The puzzle and its letters stay in the app,
// where the agent sees them too. Pure, so it is tested without a DOM or a kernel.
import { type Client, createLocal, type Local, type Part, type PartStep } from '@justfiles/app'
import type { Action } from '@justfiles/app/view'
import { type CrosswordApp, type CrosswordState, initialState, type Puzzle } from './app.ts'
import { type Cell, cellKey, type Direction, type Slot } from './puzzle.ts'

type Call = Action<CrosswordApp>

export type CrosswordWindow = {
	// The latest state pushed by the app, whoever changed it.
	app: CrosswordState
	// The typed theme, or null while the field follows the app.
	theme: string | null
	error: string | null
	// A playable cell whenever the board shows one.
	selected: Cell | null
	direction: Direction
}

export type WindowMessage =
	| { type: 'app'; state: CrosswordState | null }
	| { type: 'theme'; value: string }
	| { type: 'call'; action: Call }
	| { type: 'failed'; error: string }
	| { type: 'press'; cell: Cell }
	| { type: 'clue'; cell: Cell; direction: Direction }
	| { type: 'move'; row: number; col: number }
	| { type: 'turn' }
	| { type: 'letter'; letter: string }
	| { type: 'erase' }

// The puzzle while its board is showing.
export const board = ({ phase, puzzle }: CrosswordState): Puzzle | null =>
	phase === 'playing' || phase === 'solved' ? puzzle : null

export const playCells = ({ grid }: Puzzle): Cell[] =>
	grid.flatMap((row, r) => [...row].flatMap((ch, c) => (ch === '#' ? [] : [cellKey(r, c)])))

export const slotCells = ({ row, col, length, direction }: Slot): Cell[] =>
	Array.from({ length }, (_, i) =>
		direction === 'across' ? cellKey(row, col + i) : cellKey(row + i, col)
	)

const slotAt = ({ slots }: Puzzle, cell: Cell, direction: Direction): Slot | undefined =>
	slots.find((slot) => slot.direction === direction && slotCells(slot).includes(cell))

// The word being read, if one runs through the selection in its direction.
export function activeSlot({ app, selected, direction }: CrosswordWindow): Slot | undefined {
	const puzzle = board(app)
	return puzzle && selected ? slotAt(puzzle, selected, direction) : undefined
}

const parseCell = (cell: Cell): [number, number] => {
	const [r, c] = cell.split(',').map(Number)
	return [r ?? 0, c ?? 0]
}

export const crosswordWindow: Part<CrosswordWindow, WindowMessage, Call> = {
	init: { app: initialState, theme: null, error: null, selected: null, direction: 'across' },
	update(state, message) {
		switch (message.type) {
			case 'app':
				return { state: receive(state, message.state?.phase ? message.state : initialState) }
			case 'theme':
				return { state: { ...state, theme: message.value } }
			case 'call':
				return call(state, message.action)
			case 'failed':
				return { state: { ...state, error: message.error } }
		}

		const { app, selected, direction } = state
		const puzzle = board(app)
		if (!puzzle || !selected) return { state }
		const other = direction === 'across' ? 'down' : 'across'
		const reads = (cell: Cell, way: Direction) => slotAt(puzzle, cell, way) !== undefined
		const select = (cell: Cell, way = direction) => ({
			...state,
			selected: cell,
			direction: way
		})
		const turn = () =>
			reads(selected, direction) && reads(selected, other) ? select(selected, other) : state
		// The neighbour in the active word, or the same cell at its end.
		const step = (by: 1 | -1) => {
			const slot = activeSlot(state)
			const cells = slot ? slotCells(slot) : []
			return select(cells[cells.indexOf(selected) + by] ?? selected)
		}
		const enter = (next: CrosswordWindow, letter: string) => {
			const [row, col] = parseCell(selected)
			return call(next, { type: 'enter', params: { row, col, letter } })
		}

		switch (message.type) {
			case 'press': {
				const { cell } = message
				if (cell === selected) return { state: turn() }
				const turns = !reads(cell, direction) && reads(cell, other)
				return { state: select(cell, turns ? other : direction) }
			}
			case 'clue':
				return { state: select(message.cell, message.direction) }
			case 'move': {
				let [row, col] = parseCell(selected)
				do {
					row += message.row
					col += message.col
				} while (puzzle.grid[row]?.[col] === '#')
				if (!puzzle.grid[row]?.[col]) return { state }
				const cell = cellKey(row, col)
				const along = message.row ? 'down' : 'across'
				return { state: select(cell, reads(cell, along) ? along : direction) }
			}
			case 'turn':
				return { state: turn() }
			// A revealed letter stays, and the selection moves past it.
			case 'letter': {
				const next = step(1)
				return app.revealed.includes(selected) ? { state: next } : enter(next, message.letter)
			}
			case 'erase':
				return app.userGrid[selected] && !app.revealed.includes(selected)
					? enter(state, '')
					: { state: step(-1) }
		}
	}
}

// A board opens reading across from its first cell. Letters pushed into it leave the
// selection alone, and another puzzle moves it only if it starts elsewhere or has a block there.
function receive(state: CrosswordWindow, app: CrosswordState): CrosswordWindow {
	const shown = (each: CrosswordState) => {
		const puzzle = board(each)
		return puzzle ? playCells(puzzle) : []
	}
	const cells = shown(app)
	const { selected } = state
	const keep = selected && cells[0] === shown(state.app)[0] && cells.includes(selected)
	return {
		...state,
		app,
		selected: keep ? selected : (cells[0] ?? null),
		direction: cells.length ? state.direction : 'across'
	}
}

function call(state: CrosswordWindow, action: Call): PartStep<CrosswordWindow, Call> {
	return { state: { ...state, error: null }, effect: action }
}

// What a key does on a board still being solved. Any other key is the browser's.
export function keyMessage(
	{ app, selected }: CrosswordWindow,
	key: string
): WindowMessage | undefined {
	if (app.phase !== 'playing' || !selected) return
	switch (key) {
		case 'ArrowLeft':
			return { type: 'move', row: 0, col: -1 }
		case 'ArrowRight':
			return { type: 'move', row: 0, col: 1 }
		case 'ArrowUp':
			return { type: 'move', row: -1, col: 0 }
		case 'ArrowDown':
			return { type: 'move', row: 1, col: 0 }
		case 'Tab':
		case ' ':
			return { type: 'turn' }
		case 'Backspace':
			return { type: 'erase' }
	}
	if (/^[a-zA-Z]$/.test(key)) return { type: 'letter', letter: key.toUpperCase() }
}

// Call once per mount. A failed action comes back as a message.
export function openWindow(client: Client<CrosswordApp>): Local<CrosswordWindow, WindowMessage> {
	return createLocal(crosswordWindow, async (action, send) => {
		try {
			// `Action` pairs each name with its own params.
			await (client[action.type] as (params: unknown) => Promise<unknown>)(action.params)
		} catch (error) {
			send({ type: 'failed', error: error instanceof Error ? error.message : String(error) })
		}
	})
}

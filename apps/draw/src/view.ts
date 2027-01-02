// Draw's whole screen as data. gui.tsx draws its surfaces, the Excalidraw canvas and the
// gallery's thumbnails, and carries out the commands.
import { button, field, stack, surface, text, type ViewNode } from '@justfiles/app/view'
import type { Drawing, DrawState } from './app.ts'
import type { DrawWindow, WindowMessage } from './window.ts'

// What the canvas has to carry out, since it holds the scene.
export type Command =
	| { type: 'new' | 'browse' | 'startPresenting' | 'save' | 'submitName' }
	| { type: 'open'; path: string }

export type DrawMessage = WindowMessage | Command

type Region = ViewNode<DrawMessage>

const EXT = '.excalidraw'
export const titleOf = (path: string) => path.slice(1, -EXT.length)

export function screen(state: DrawState, window: DrawWindow): Region {
	const { naming, saving, gallery, deck } = window
	return stack(
		{ name: deck ? 'presenting' : gallery ? 'browsing' : 'draw' },
		!deck && (naming === null ? bar(state, gallery !== null) : namePrompt(naming, saving)),
		stack(
			{ name: 'body', grow: true },
			// Always here, and hidden while browsing: taking the canvas away would lose its scene.
			surface({ name: 'canvas', grow: true }),
			gallery && tiles(gallery),
			deck && slideBar(deck)
		)
	)
}

function bar({ openPath, error }: DrawState, browsing: boolean): Region {
	const draft = openPath === null
	return stack(
		{ key: 'bar', name: 'bar', axis: 'row', gap: 'medium' },
		text(browsing ? 'Gallery' : draft ? 'Untitled draft' : titleOf(openPath), {
			name: 'title',
			strong: !draft,
			tone: draft ? 'muted' : undefined,
			truncate: true
		}),
		error && text(error, { name: 'error', tone: 'danger', truncate: true }),
		stack({ name: 'spacer', grow: true }),
		button({ name: 'new', press: { type: 'new' } }, 'New'),
		browsing
			? button({ name: 'gallery', press: { type: 'gallery', drawings: null } }, 'Close')
			: button({ name: 'gallery', press: { type: 'browse' } }, 'Gallery'),
		!browsing && button({ name: 'present', press: { type: 'startPresenting' } }, 'Present'),
		!browsing && button({ name: 'save', press: { type: 'save' } }, 'Save')
	)
}

function namePrompt(value: string, saving: boolean): Region {
	return stack(
		{ key: 'naming', name: 'bar', axis: 'row', gap: 'medium' },
		field({
			name: 'name',
			label: 'Drawing name',
			placeholder: 'Drawing name…',
			autofocus: true,
			readOnly: saving,
			grow: true,
			change: { type: 'name', value },
			submit: { type: 'submitName' },
			keys: saving ? undefined : { Escape: { type: 'cancelName' } }
		}),
		button({ name: 'submit-name', disabled: saving, press: { type: 'submitName' } }, 'Save'),
		button({ name: 'cancel-name', disabled: saving, press: { type: 'cancelName' } }, 'Cancel')
	)
}

function tiles(drawings: Drawing[]): Region {
	return stack(
		{ name: 'tiles' },
		drawings.length === 0 && text('No saved drawings yet', { name: 'empty' }),
		...drawings.map(({ path, title }) =>
			button(
				{ key: path, name: 'tile', kind: 'plain', press: { type: 'open', path } },
				surface({ name: 'thumbnail', id: path }),
				text(title, { name: 'tile-title', truncate: true })
			)
		)
	)
}

function slideBar({ slide, slides }: NonNullable<DrawWindow['deck']>): Region {
	return stack(
		{ name: 'slides', axis: 'row', gap: 'medium' },
		button(
			{
				name: 'previous',
				hint: 'Previous slide',
				disabled: slide === 0,
				press: { type: 'step', by: -1 }
			},
			'‹'
		),
		text(`${slide + 1} / ${slides}`, { name: 'count' }),
		button(
			{
				name: 'next',
				hint: 'Next slide',
				disabled: slide === slides - 1,
				press: { type: 'step', by: 1 }
			},
			'›'
		),
		button({ name: 'exit', hint: 'Exit presentation (Esc)', press: { type: 'exit' } }, 'Exit')
	)
}

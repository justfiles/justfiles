// Icon's whole screen as data. gui.tsx draws its surfaces, the Excalidraw canvas with the
// output window over it, the previews and the gallery's thumbnails, and carries out the
// commands.
import {
	button,
	color,
	field,
	stack,
	surface,
	text,
	toggle,
	type ViewNode
} from '@justfiles/app/view'
import type { IconProject, IconState } from './app.ts'
import { ICON_SIZE } from './icon-document.ts'
import { DEFAULT_CANVAS_COLOR, type IconWindow, type WindowMessage } from './window.ts'

// What the canvas has to carry out, since it holds the scene.
export type Command =
	| { type: 'new' | 'browse' | 'fit' | 'save' | 'submitName' }
	| { type: 'export'; format: 'png' | 'svg' }
	| { type: 'open'; path: string }

export type IconMessage = WindowMessage | Command

type Region = ViewNode<IconMessage>

const EXT = '.excalidraw'
export const titleOf = (path: string) => path.slice(1, -EXT.length)

const PREVIEW_SIZES = [256, 128, 64, 32, 16]

const CANVAS_COLORS = [
	{ name: 'White', value: '#ffffff' },
	{ name: 'Blue', value: '#1677ff' },
	{ name: 'Purple', value: '#7c3aed' },
	{ name: 'Pink', value: '#e11d74' },
	{ name: 'Red', value: '#ef4444' },
	{ name: 'Orange', value: '#f97316' },
	{ name: 'Gold', value: '#eab308' },
	{ name: 'Green', value: '#22c55e' },
	{ name: 'Teal', value: '#06b6d4' }
]

export function screen(state: IconState, window: IconWindow): Region {
	const { naming, saving, gallery } = window
	return stack(
		{ name: gallery ? 'browsing' : 'icon' },
		naming === null ? bar(state, window) : namePrompt(naming, saving),
		stack(
			{ name: 'workspace', axis: 'row', align: 'stretch', grow: true },
			// Always here, and hidden while browsing: taking the canvas away would lose its scene.
			surface({ name: 'canvas', grow: true }),
			previews(window),
			gallery && tiles(gallery)
		)
	)
}

function bar({ openPath, error }: IconState, { gallery, grid, exporting }: IconWindow): Region {
	const draft = openPath === null
	const title = gallery ? 'Icon projects' : draft ? 'Untitled icon' : titleOf(openPath)
	const actions: Region[] = gallery
		? [button({ name: 'gallery', press: { type: 'gallery', projects: null } }, 'Close')]
		: [
				button({ name: 'gallery', press: { type: 'browse' } }, 'Projects'),
				button({ name: 'fit', press: { type: 'fit' } }, 'Fit artwork'),
				button({ name: 'grid', pressed: grid, press: { type: 'grid', value: !grid } }, 'Grid'),
				exporter('png', exporting),
				exporter('svg', exporting),
				button({ name: 'save', press: { type: 'save' } }, 'Save')
			]
	return stack(
		{ key: 'bar', name: 'bar', axis: 'row', gap: 'medium' },
		text(title, {
			name: 'title',
			strong: !draft,
			tone: draft ? 'muted' : undefined,
			truncate: true
		}),
		error && text(error, { name: 'error', tone: 'danger', truncate: true }),
		stack({ name: 'spacer', grow: true }),
		button({ name: 'new', press: { type: 'new' } }, 'New'),
		...actions
	)
}

function exporter(format: 'png' | 'svg', exporting: boolean): Region {
	return button(
		{ name: format, disabled: exporting, press: { type: 'export', format } },
		format.toUpperCase()
	)
}

function namePrompt(value: string, saving: boolean): Region {
	return stack(
		{ key: 'naming', name: 'bar', axis: 'row', gap: 'medium' },
		field({
			name: 'name',
			label: 'Icon name',
			placeholder: 'Icon name…',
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

function tiles(projects: IconProject[]): Region {
	return stack(
		{ name: 'tiles' },
		projects.length === 0 && text('No saved icon projects yet', { name: 'empty' }),
		...projects.map(({ path, title }) =>
			button(
				{ key: path, name: 'tile', kind: 'plain', press: { type: 'open', path } },
				surface({ name: 'thumbnail', id: path }),
				text(title, { name: 'tile-title', truncate: true })
			)
		)
	)
}

function previews({ exportBackground, canvasColor, problem, saving }: IconWindow): Region {
	return stack(
		{ name: 'previews', role: 'group', label: 'Icon output previews' },
		stack(
			{ name: 'options' },
			stack(
				{ name: 'output', axis: 'row', gap: 'medium', align: 'baseline' },
				text('Output', { strong: true }),
				text(`${ICON_SIZE} × ${ICON_SIZE} px`, { name: 'note' })
			),
			toggle({
				name: 'export-background',
				label: 'Show canvas background',
				showLabel: true,
				disabled: saving,
				change: { type: 'exportBackground', value: exportBackground }
			}),
			palette(canvasColor, saving)
		),
		problem && text(problem, { name: 'problem', tone: 'danger' }),
		stack({ name: 'preview-list', align: 'center' }, ...PREVIEW_SIZES.map(preview)),
		text(
			'Zoom and pan the artwork behind the fixed purple output window. Grid overlays Apple’s app icon keylines; it is a guide only and never exports.',
			{ name: 'note' }
		)
	)
}

// The last one takes any color, and is accented when no other one matches.
function palette(canvasColor: string, disabled: boolean): Region {
	const current = canvasColor.toLowerCase()
	return stack(
		{
			name: 'palette',
			role: 'group',
			label: 'Canvas background color',
			axis: 'row',
			gap: 'medium'
		},
		...CANVAS_COLORS.map(({ name, value }) =>
			button({
				key: value,
				name: 'swatch',
				kind: 'plain',
				swatch: value,
				label: `${name} canvas background`,
				hint: name,
				pressed: value === current,
				disabled,
				press: { type: 'canvasColor', value }
			})
		),
		stack(
			{
				name: 'custom',
				tone: CANVAS_COLORS.some(({ value }) => value === current) ? undefined : 'accent'
			},
			color({
				name: 'custom-color',
				label: 'Custom canvas background color',
				hint: 'Custom color',
				disabled,
				change: {
					type: 'canvasColor',
					// The canvas also takes colors that a color input cannot show.
					value: /^#[0-9a-f]{6}$/i.test(canvasColor) ? canvasColor : DEFAULT_CANVAS_COLOR
				}
			})
		)
	)
}

function preview(size: number): Region {
	return stack(
		{ key: String(size), name: 'preview', align: 'center' },
		surface({ name: 'preview-graphic', id: String(size) }),
		text(`${size} × ${size}`, { name: 'preview-size' })
	)
}

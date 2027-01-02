// What one window of Icon keeps to itself: the name being typed, the gallery, the export
// under way and the options beside the canvas. The open project stays in the app, and its
// scene stays with the canvas in gui.tsx, which saves these options with it.
import type { Part } from '@justfiles/app'
import type { IconProject } from './app.ts'
import { DEFAULT_ICON_SETTINGS, type IconSettings } from './icon-document.ts'

export const DEFAULT_CANVAS_COLOR = '#ffffff'

type Options = Pick<IconSettings, 'exportBackground' | 'grid'> & { canvasColor: string }

export type IconWindow = Options & {
	// The name typed so far for the draft, or `null` while nothing asks for one.
	naming: string | null
	// While the draft is saved under that name, neither may change.
	saving: boolean
	// The saved projects while the gallery covers the canvas, which stays as it is below.
	gallery: IconProject[] | null
	exporting: boolean
	// Why the last preview or export failed.
	problem: string | null
}

export type WindowMessage =
	// Opens the name prompt too, with the text to start from.
	| { type: 'name'; value: string }
	| { type: 'cancelName' }
	| { type: 'saving'; value: boolean }
	| { type: 'gallery'; projects: IconProject[] | null }
	// The options of a project that has just been read.
	| { type: 'loaded'; options: Options }
	| { type: 'exportBackground' | 'grid'; value: boolean }
	| { type: 'canvasColor'; value: string }
	| { type: 'previewed'; problem: string | null }
	| { type: 'exporting' }
	| { type: 'exported'; problem?: string }

export const iconWindow: Part<IconWindow, WindowMessage> = {
	init: {
		exportBackground: DEFAULT_ICON_SETTINGS.exportBackground,
		grid: DEFAULT_ICON_SETTINGS.grid,
		canvasColor: DEFAULT_CANVAS_COLOR,
		naming: null,
		saving: false,
		gallery: null,
		exporting: false,
		problem: null
	},
	update(state, message) {
		switch (message.type) {
			case 'name':
				return { state: { ...state, naming: message.value } }
			case 'cancelName':
				return { state: { ...state, naming: null, saving: false } }
			case 'saving':
				return { state: { ...state, saving: message.value } }
			case 'gallery':
				return { state: { ...state, gallery: message.projects } }
			case 'loaded':
				return { state: { ...state, ...message.options } }
			case 'exportBackground':
			case 'grid':
				return { state: { ...state, [message.type]: message.value } }
			// The canvas reports its color with every change to the scene.
			case 'canvasColor': {
				if (message.value === state.canvasColor) return { state }
				return { state: { ...state, canvasColor: message.value } }
			}
			case 'previewed': {
				if (message.problem === state.problem) return { state }
				return { state: { ...state, problem: message.problem } }
			}
			case 'exporting':
				return { state: { ...state, exporting: true, problem: null } }
			// A preview that failed meanwhile keeps its reason.
			case 'exported':
				return { state: { ...state, exporting: false, problem: message.problem ?? state.problem } }
		}
	}
}

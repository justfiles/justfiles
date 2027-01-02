// What one window of Draw keeps to itself: the name being typed, the gallery and the slide
// shown. The open drawing stays in the app, and its scene stays with the canvas in gui.tsx.
import type { Part } from '@justfiles/app'
import type { Drawing } from './app.ts'

export type DrawWindow = {
	// The name typed so far for the draft, or `null` while nothing asks for one.
	naming: string | null
	// While the draft is saved under that name, neither may change.
	saving: boolean
	// The saved drawings while the gallery covers the canvas, which stays as it is below.
	gallery: Drawing[] | null
	// The slide shown while presenting, counted from 0.
	deck: { slide: number; slides: number } | null
}

export type WindowMessage =
	// Opens the name prompt too, with the text to start from.
	| { type: 'name'; value: string }
	| { type: 'cancelName' }
	| { type: 'saving'; value: boolean }
	| { type: 'gallery'; drawings: Drawing[] | null }
	| { type: 'present'; slides: number }
	| { type: 'step'; by: number }
	| { type: 'exit' }

export const drawWindow: Part<DrawWindow, WindowMessage> = {
	init: { naming: null, saving: false, gallery: null, deck: null },
	update(state, message) {
		switch (message.type) {
			case 'name':
				return { state: { ...state, naming: message.value } }
			case 'cancelName':
				return { state: { ...state, naming: null, saving: false } }
			case 'saving':
				return { state: { ...state, saving: message.value } }
			// The gallery covers the canvas, so the slides end.
			case 'gallery':
				return { state: { ...state, gallery: message.drawings, deck: null } }
			case 'present': {
				if (state.gallery || message.slides < 1) return { state }
				return { state: { ...state, deck: { slide: 0, slides: message.slides } } }
			}
			case 'step': {
				if (!state.deck) return { state }
				const { slide, slides } = state.deck
				const next = Math.min(slides - 1, Math.max(0, slide + message.by))
				return next === slide ? { state } : { state: { ...state, deck: { slide: next, slides } } }
			}
			case 'exit':
				return { state: { ...state, deck: null } }
		}
	}
}

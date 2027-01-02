// What one Dictionary window keeps to itself: the reader's unsent text, the lookup it
// is waiting for, and a message about what was just typed. None of it belongs in
// persisted, agent-visible state. Pure, so it is tested without a DOM or a kernel.
import type { Part } from '@justfiles/app'
import { type DictionaryState, initialState } from './app.ts'
import { normalizeTerm } from './lookup.ts'

export type WindowState = {
	// The latest state pushed by the app, whoever changed it.
	app: DictionaryState
	// The reader's own text, or null while the field follows the app.
	draft: string | null
	// The word this window is looking up. One at a time, so a reply needs no request ID.
	pending: string | null
	notice: string | null
}

export type WindowMessage =
	| { type: 'app'; state: DictionaryState | null }
	| { type: 'edit'; value: string }
	| { type: 'submit' }
	| { type: 'retry' }
	// The app call ended. Its answer arrives as app state; only a rejection says more.
	| { type: 'settled'; error?: string }

export type WindowEffect = { type: 'lookup'; word: string } | { type: 'focus' }

export const reason = (error: unknown): string =>
	error instanceof Error ? error.message : 'Something went wrong.'

// The field follows the committed query, including a lookup the AGENT ran, so
// submitting again repeats THIS word and not a stale one.
export const fieldValue = ({ app, draft, pending }: WindowState): string =>
	draft ?? pending ?? app.query

// The one thing the result region shows: null for a lookup in progress, a notice, or the
// app's last answer. Typing never changes it, so its identity says when to redraw.
export type Shown = DictionaryState | string | null
export const shown = ({ app, pending, notice }: WindowState): Shown =>
	pending === null ? notice || app : null

function lookup(state: WindowState, raw: string) {
	if (state.pending !== null) return { state }
	try {
		const word = normalizeTerm(raw)
		return {
			state: { ...state, draft: null, pending: word, notice: null },
			effect: { type: 'lookup', word } as const
		}
	} catch (error) {
		return { state: { ...state, notice: reason(error) } }
	}
}

export const dictionaryWindow: Part<WindowState, WindowMessage, WindowEffect> = {
	init: { app: initialState, draft: null, pending: null, notice: null },
	update(state, message) {
		switch (message.type) {
			case 'app': {
				const app = message.state ?? initialState
				if (app === state.app) return { state }
				// A newly settled answer replaces a notice; a lookup just starting is idle.
				return { state: { ...state, app, notice: app.status === 'idle' ? state.notice : null } }
			}
			case 'edit':
				return { state: { ...state, draft: message.value } }
			case 'submit':
				return lookup(state, fieldValue(state))
			case 'retry':
				return lookup(state, state.app.query)
			case 'settled': {
				if (state.pending === null) return { state }
				// A rejected word was never answered, so it goes back to being the reader's.
				const draft = message.error === undefined ? state.draft : fieldValue(state)
				return {
					state: { ...state, draft, pending: null, notice: message.error ?? null },
					effect: { type: 'focus' }
				}
			}
		}
	}
}

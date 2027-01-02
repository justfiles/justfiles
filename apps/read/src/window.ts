// What one window keeps to itself: its unsent draft, which pane a narrow window shows,
// the deletion it is asking about, and the last failure. The reading list, the open item,
// the read filter and the selection stay in the app, where the agent sees them too.
import {
	type Client,
	createLocal,
	type Local,
	lift,
	type Part,
	type PartStep
} from '@justfiles/app'
import type { Action } from '@justfiles/app/view'
import type { Item, ReadApp, ReadState } from './app.ts'

type Call = Action<ReadApp>
type Save = Extract<Call, { type: 'save' | 'savePdf' }>

export type ReadWindow = {
	model: ReadState
	draft: string
	// How many saves are on their way.
	saving: number
	// Drafts that failed to save while the field already held another one.
	unsent: string[]
	notice: string | null
	showList: boolean
	removal: Confirm<Item>
}

export type ReadMessage =
	| { type: 'state'; state: ReadState | null }
	| { type: 'draft'; value: string }
	| { type: 'submit' }
	| { type: 'retry' | 'discard'; draft: string }
	| { type: 'paste'; action: Save }
	| { type: 'pasteInstead' }
	| { type: 'call'; action: Call }
	| { type: 'remove'; slug: string }
	| Answer
	| { type: 'back' }
	| { type: 'dismiss' }
	| { type: 'saved'; draft?: string; error?: string }
	| { type: 'failed'; error: string }

export type ReadEffect =
	| { type: 'call'; action: Call }
	// `draft` is the text as typed, kept if the save fails.
	| { type: 'save'; action: Save; draft?: string }
	| { type: 'focusDraft' }

// A yes-or-no question about something, one at a time. An answer names the question it
// was shown with, so a repeated or late one does nothing.
type Confirm<T> = { question: number; about: T | null }
type Answer = { type: 'answer'; question: number; yes: boolean }

const confirm = <T>(): Part<Confirm<T>, { type: 'ask'; about: T } | Answer, never, T> => ({
	init: { question: 0, about: null },
	update(state, message) {
		if (message.type === 'ask')
			return { state: { question: state.question + 1, about: message.about } }
		if (state.about === null || message.question !== state.question) return { state }
		return { state: { ...state, about: null }, output: message.yes ? state.about : undefined }
	}
})

const removal = confirm<Item>()

const empty: ReadState = {
	items: [],
	current: null,
	showRead: false,
	selection: null,
	pending: [],
	failed: [],
	revision: 0
}

export const readWindow: Part<ReadWindow, ReadMessage, ReadEffect> = {
	init: {
		model: empty,
		draft: '',
		saving: 0,
		unsent: [],
		notice: null,
		showList: false,
		removal: removal.init
	},
	update(state, message) {
		switch (message.type) {
			case 'state': {
				const next = { ...state, model: { ...empty, ...message.state } }
				const { question, about } = state.removal
				return !about || next.model.items.some((item) => sameItem(item, about))
					? { state: next }
					: answer(next, { type: 'answer', question, yes: false })
			}
			case 'draft':
				return { state: { ...state, draft: message.value } }
			case 'submit': {
				if (!state.draft.trim() || state.saving) return { state }
				return saveDraft({ ...state, draft: '' }, state.draft)
			}
			// Both name the text, so a repeated click cannot reach another one.
			case 'retry':
			case 'discard': {
				const { type, draft } = message
				if (!state.unsent.includes(draft) || (type === 'retry' && state.saving)) return { state }
				const next = { ...state, unsent: state.unsent.filter((text) => text !== draft) }
				return type === 'retry' ? saveDraft(next, draft) : { state: next }
			}
			case 'paste':
				return {
					state: { ...state, saving: state.saving + 1, notice: null },
					effect: { type: 'save', action: message.action }
				}
			case 'saved': {
				const { draft, error } = message
				const next = { ...state, saving: state.saving - 1, notice: error ?? state.notice }
				if (error === undefined || draft === undefined) return { state: next }
				// Only an empty field takes the text back: anything typed since is another draft.
				if (!state.draft) return { state: { ...next, draft } }
				return { state: { ...next, unsent: [...new Set([...state.unsent, draft])] } }
			}
			case 'pasteInstead':
				return { state: { ...state, draft: '' }, effect: { type: 'focusDraft' } }
			case 'call': {
				const showList = state.showList && message.action.type !== 'open'
				return { state: { ...state, showList, notice: null }, effect: message }
			}
			case 'failed':
				return { state: { ...state, notice: message.error } }
			case 'remove': {
				const about = state.model.items.find((item) => item.slug === message.slug)
				return about ? answer(state, { type: 'ask', about }) : { state }
			}
			case 'answer':
				return answer(state, message)
			case 'back':
				return { state: { ...state, showList: true } }
			case 'dismiss':
				return { state: { ...state, notice: null } }
		}
	}
}

function saveDraft(state: ReadWindow, draft: string): PartStep<ReadWindow, ReadEffect> {
	return {
		state: { ...state, saving: state.saving + 1, notice: null },
		effect: { type: 'save', action: { type: 'save', params: { input: draft.trim() } }, draft }
	}
}

function answer(
	state: ReadWindow,
	message: Parameters<typeof removal.update>[1]
): PartStep<ReadWindow, ReadEffect> {
	return lift(removal.update(state.removal, message), {
		state: (next) => (next === state.removal ? state : { ...state, removal: next }),
		output: (step, { slug }): PartStep<ReadWindow, ReadEffect> => ({
			state: { ...step.state, notice: null },
			effect: { type: 'call', action: { type: 'remove', params: { slug } } }
		})
	})
}

// A folder can be deleted and its name taken by another item. An item saved by an older
// version gains its key later, which does not make it another one.
function sameItem(a: Item, b: Item): boolean {
	return a.slug === b.slug && a.savedAt === b.savedAt && (!a.key || !b.key || a.key === b.key)
}

export function currentItem({ model }: ReadWindow): Item | null {
	return model.items.find((item) => item.slug === model.current) ?? null
}

// Call once per mount. Every failed action comes back as a message.
export function openWindow(
	client: Client<ReadApp>,
	focusDraft: () => void
): Local<ReadWindow, ReadMessage> {
	return createLocal(readWindow, async (effect, send) => {
		if (effect.type === 'focusDraft') return focusDraft()
		let error: string | undefined
		try {
			await call(client, effect.action)
		} catch (cause) {
			error = errorText(cause)
		}
		if (effect.type === 'save') send({ type: 'saved', draft: effect.draft, error })
		else if (error !== undefined) send({ type: 'failed', error })
	})
}

// Typed as one action at a time, so each name keeps its own params.
type Params = { [K in Call['type']]: Extract<Call, { type: K }>['params'] }

function call<K extends Call['type']>(
	client: { [P in K]: (params: Params[P]) => Promise<unknown> },
	action: { [P in K]: { type: P; params: Params[P] } }[K]
): Promise<unknown> {
	return client[action.type](action.params)
}

export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

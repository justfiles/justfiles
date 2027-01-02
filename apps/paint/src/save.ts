// Saving the picture, as one Paint window sees it: one save at a time, and why the last
// one never reached the app. A write that fails later comes back in the app's state.
import { createLocal, type Part } from '@justfiles/app'

export type Saving = { busy: boolean; error: string | null }

export type SaveMessage = { type: 'save' } | { type: 'settled'; error?: string }

export const saving: Part<Saving, SaveMessage, 'write'> = {
	init: { busy: false, error: null },
	update(state, message) {
		if (message.type === 'settled') return { state: { busy: false, error: message.error ?? null } }
		if (state.busy) return { state }
		return { state: { busy: true, error: null }, effect: 'write' }
	}
}

// Call once per mount.
export const createSaving = (write: () => Promise<unknown>) =>
	createLocal(saving, async (_effect, send) => {
		let error: string | undefined
		try {
			await write()
		} catch (cause) {
			error = cause instanceof Error ? cause.message : String(cause)
		}
		send({ type: 'settled', error })
	})

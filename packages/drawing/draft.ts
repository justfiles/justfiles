// What Draw and Icon do with the one unsaved draft: replace it with an empty one, or save it
// under a name. Each takes several steps, and meanwhile the user, the agent or another window
// can edit the draft, open something else or close the window.

// The app's own actions.
export interface DraftActions {
	readScene(params: { path: string }): Promise<{ json: string }>
	save(params: { path: string; json: string }): Promise<unknown>
	newDraft(params: Record<never, never>): Promise<unknown>
	promote(params: { name: string; json: string }): Promise<{ path: string }>
	open(params: { path: string }): Promise<unknown>
}

export interface DraftWindow {
	// A number that changes whenever the window starts or ends loading a document, or closes.
	load(): number
	// Saves what the canvas has not saved yet.
	flush(): Promise<unknown>
	// The draft as it is on the canvas, or null while the window is not showing it.
	scene(): string | null
	// Asks whether to discard the draft.
	confirm(): Promise<boolean>
	// Leaves the gallery, and empties the canvas if it shows the draft.
	clear(shown: boolean): void
	// Holds the canvas and the name prompt still, or frees them again.
	saving(on: boolean): void
	// Closes the name prompt.
	saved(): void
}

// Does one thing at a time: a call made during another does nothing.
export function createDraft(
	{ path, empty }: { path: string; empty: string },
	actions: DraftActions,
	window: DraftWindow
): { discard(): Promise<void>; promote(name: string): Promise<void> } {
	let busy = false
	// `same` tells whether the window still shows what it did at the start.
	const alone = async (work: (same: () => boolean) => Promise<void>) => {
		if (busy) return
		busy = true
		const load = window.load()
		try {
			await work(() => window.load() === load)
		} finally {
			busy = false
		}
	}
	const read = async () => (await actions.readScene({ path })).json

	return {
		// Asks first if the draft holds something. The answer counts only for that draft.
		discard: () =>
			alone(async (same) => {
				await window.flush()
				if (!same()) return
				const canvas = window.scene()
				const asked = canvas ?? (await read())
				if (!same()) return
				if (!isEmpty(asked)) {
					if (!(await window.confirm()) || !same()) return
					const now = window.scene() ?? (await read())
					if (now !== asked || !same()) return
				}
				const shown = canvas !== null
				window.clear(shown)
				await actions.save({ path, json: empty })
				if (!shown && same()) await actions.newDraft({})
			}),

		// Saves the draft as a new file and opens that, unless the window has moved on.
		promote: (typed) =>
			alone(async (same) => {
				const name = typed.trim()
				if (!name) return
				window.saving(true)
				try {
					await window.flush()
					const json = same() ? window.scene() : null
					if (json === null) return
					const saved = await actions.promote({ name, json })
					if (!same()) return
					await actions.open({ path: saved.path })
					if (same()) window.saved()
				} finally {
					window.saving(false)
				}
			})
	}
}

// Anything that cannot be read as a scene may still be worth keeping, so it is not empty.
function isEmpty(json: string): boolean {
	if (!json.trim()) return true
	try {
		const scene = JSON.parse(json) as { elements?: unknown } | null
		const elements = scene?.elements
		return Array.isArray(elements) && elements.every((element) => element?.isDeleted === true)
	} catch {
		return false
	}
}

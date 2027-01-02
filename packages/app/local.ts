import type { Part } from './part.ts'

// One window's private state: never persisted, never visible to the agent. App
// snapshots, including the initial null, arrive through `send` like any input.
export interface Local<State, Message> {
	readonly state: State
	// Applied before it returns. From inside a listener or an effect it is queued
	// behind the message in progress instead. Does nothing once disposed.
	send(message: Message): void
	// Called after each change, not on subscribing.
	subscribe(listener: (state: State) => void): () => void
	dispose(): void
}

export function createLocal<State, Message>(part: Part<State, Message>): Local<State, Message>
// `run` carries out an effect once its state is published, and reports success and
// failure alike through the given `send`. Work it starts is its own to cancel.
export function createLocal<State, Message, Effect>(
	part: Part<State, Message, Effect>,
	run: (effect: Effect, send: (message: Message) => void) => void
): Local<State, Message>
export function createLocal<State, Message, Effect>(
	part: Part<State, Message, Effect>,
	run?: (effect: Effect, send: (message: Message) => void) => void
): Local<State, Message> {
	let state = part.init
	let disposed = false
	let draining = false
	const queue: Message[] = []
	const listeners = new Set<(state: State) => void>()

	function send(message: Message): void {
		if (disposed) return
		queue.push(message)
		if (draining) return
		draining = true
		// One throwing update, listener or effect must not cost the others their turn:
		// drain everything, then throw what failed to the outermost sender.
		const errors: unknown[] = []
		const attempt = (work: () => void) => {
			try {
				work()
			} catch (error) {
				errors.push(error)
			}
		}
		while (queue.length) {
			const next = queue.shift() as Message
			attempt(() => {
				const step = part.update(state, next)
				if (!Object.is(step.state, state)) {
					state = step.state
					// A copy, so resubscribing waits for the next change; removal counts at once.
					for (const listener of [...listeners])
						if (listeners.has(listener)) attempt(() => listener(state))
				}
				const { effect } = step
				if (effect !== undefined && !disposed) run?.(effect, send)
			})
		}
		draining = false
		if (errors.length > 1) throw new AggregateError(errors, 'Several local updates failed')
		if (errors.length) throw errors[0]
	}

	return {
		get state() {
			return state
		},
		send,
		subscribe(listener) {
			listeners.add(listener)
			return () => {
				listeners.delete(listener)
			}
		},
		dispose() {
			disposed = true
			queue.length = 0
			listeners.clear()
		}
	}
}

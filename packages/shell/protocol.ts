import type { AuthEvent, ThinkingLevel } from '@earendil-works/pi-ai'
import type { Observed, Settled, TranscriptEvent } from '@justfiles/ghost'

// The socket protocol: JSON lines, one message per line, each way. A connection gets the
// ghost's watch stream from the start, snapshot first.

export type Request =
	/** `context` says where the user asked from; the model reads it beside `text`. */
	| { type: 'ask'; id: string; text: string; cwd: string; context?: string; steer?: boolean }
	/**
	 * One batch of the user's activity, at most `OBSERVATION_LIMIT` characters, for the agent to
	 * remark on or pass over in silence. Never an ask: a daemon without it refuses the request.
	 */
	| { type: 'observe'; id: string; text: string; cwd: string }
	/**
	 * One completion outside the conversation: no transcript, tools or memory. `model` is an
	 * id on the provider in use, the ghost's model without; `effort` a thinking level.
	 */
	| { type: 'quick'; text: string; system?: string; model?: string; effort?: ThinkingLevel }
	| { type: 'abort' }
	| { type: 'new'; handoff?: string }
	| { type: 'status' }
	/** Sign in with ChatGPT; `device` takes the legacy device code flow instead. */
	| { type: 'login'; device?: boolean }

export type Reply =
	| TranscriptEvent
	/** The ask with this `id` is answered or failed. */
	| ({ type: 'settled' } & Settled)
	/** How the observation with this `id` ended, to its client alone. */
	| ({ type: 'observed' } & Observed)
	/** The answer to a `quick`, to its client alone. */
	| { type: 'quick'; text: string }
	/** An `abort`, `new` or `login` is done. */
	| { type: 'done'; request: 'abort' | 'new' | 'login' }
	/** A step of a login in progress: the URL to open, a device code, progress. */
	| { type: 'auth'; event: AuthEvent }
	| { type: 'error'; message: string }

export function encode(message: Request | Reply): string {
	return `${JSON.stringify(message)}\n`
}

/**
 * Feed it text as it arrives; it calls `onMessage` once per complete line, or `onInvalid`
 * for a line that is not JSON.
 */
export function decoder(
	onMessage: (message: unknown) => void,
	onInvalid: (line: string) => void = () => {}
): (chunk: string) => void {
	let buffer = ''
	const parse = (line: string) => {
		let message: unknown
		try {
			message = JSON.parse(line)
		} catch {
			return onInvalid(line)
		}
		onMessage(message)
	}
	return (chunk) => {
		buffer += chunk
		let end = buffer.indexOf('\n')
		while (end >= 0) {
			const line = buffer.slice(0, end)
			buffer = buffer.slice(end + 1)
			if (line.trim() !== '') parse(line)
			end = buffer.indexOf('\n')
		}
	}
}

/** The most characters one observation's batch holds. */
export const OBSERVATION_LIMIT = 64 * 1024

/** A normalized absolute Volume path, as `volumeCwd` makes: `/`, or `/a/b` with no `.` or `..`. */
function isVolumePath(path: unknown): boolean {
	return (
		typeof path === 'string' &&
		(path === '/' ||
			(path.startsWith('/') &&
				path
					.slice(1)
					.split('/')
					.every((part) => part !== '' && part !== '.' && part !== '..')))
	)
}

/** The thinking levels settings.json and quick commands accept. */
export const THINKING_LEVELS: readonly ThinkingLevel[] = [
	'minimal',
	'low',
	'medium',
	'high',
	'xhigh',
	'max'
]

const OBSERVE_FIELDS = new Set(['type', 'id', 'text', 'cwd'])

/** `message` as a request, or undefined when it is not one. */
export function asRequest(message: unknown): Request | undefined {
	if (typeof message !== 'object' || message === null) return undefined
	const m = message as Record<string, unknown>
	const optional = (key: string, type: string) => m[key] === undefined || typeof m[key] === type
	switch (m.type) {
		case 'ask':
			return typeof m.id === 'string' &&
				typeof m.text === 'string' &&
				typeof m.cwd === 'string' &&
				optional('context', 'string') &&
				optional('steer', 'boolean')
				? (m as Request)
				: undefined
		case 'observe':
			// Nothing else: an option it lacks, such as steer or context, is refused, not dropped.
			return Object.keys(m).every((key) => OBSERVE_FIELDS.has(key)) &&
				typeof m.id === 'string' &&
				m.id !== '' &&
				typeof m.text === 'string' &&
				m.text.trim() !== '' &&
				m.text.length <= OBSERVATION_LIMIT &&
				isVolumePath(m.cwd)
				? (m as Request)
				: undefined
		case 'quick':
			return typeof m.text === 'string' &&
				optional('system', 'string') &&
				optional('model', 'string') &&
				(m.effort === undefined || THINKING_LEVELS.includes(m.effort as ThinkingLevel))
				? (m as Request)
				: undefined
		case 'new':
			return optional('handoff', 'string') ? (m as Request) : undefined
		case 'login':
			return optional('device', 'boolean') ? (m as Request) : undefined
		case 'abort':
		case 'status':
			return m as Request
	}
	return undefined
}

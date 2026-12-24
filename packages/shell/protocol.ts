import type { AuthEvent, ThinkingLevel } from '@earendil-works/pi-ai'
import {
	type Origin as GhostOrigin,
	invalidOrigin,
	isVolumePath,
	type Observed,
	type Settled,
	type TranscriptEvent
} from '@justfiles/ghost'

/**
 * Where an ask or observation comes from, resolved by its client: the workspace's real root on
 * this machine, the directory in it as a Volume path, the KB's real directory or `null` for none,
 * and optionally what sent it and the file it is about, a Volume path.
 */
export type Origin = Required<Pick<GhostOrigin, 'workspace' | 'cwd'>> & {
	kb: { path: string; name?: string } | null
} & Pick<GhostOrigin, 'from' | 'file'>

export type Request =
	| { type: 'watch' }
	/** `context` says more of where the user asked from; the model reads it beside `text`. */
	| {
			type: 'ask'
			id: string
			text: string
			origin: Origin
			context?: string
			steer?: boolean
			stream?: boolean
	  }
	/**
	 * One batch of the user's activity, at most `OBSERVATION_LIMIT` characters, for the agent to
	 * remark on or pass over in silence. Never an ask: a daemon without it refuses the request.
	 */
	| { type: 'observe'; id: string; text: string; origin: Origin }
	/**
	 * One completion outside the conversation: no transcript, tools or memory. `model` is an
	 * id on the provider in use, the ghost's model without; `effort` a thinking level.
	 */
	| { type: 'quick'; text: string; system?: string; model?: string; effort?: ThinkingLevel }
	| { type: 'abort' }
	| { type: 'new'; handoff?: string }
	| { type: 'status' }
	/** Stop the daemon. Its answer is the connection closing; the client starts the next one. */
	| { type: 'restart' }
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

const ORIGIN_FIELDS = new Set(['workspace', 'cwd', 'kb', 'from', 'file'])

/**
 * Whether `origin` is one, and nothing else: real paths are absolute and normalized as Volume
 * paths are, which the client's `realpath` makes them.
 */
function isOrigin(origin: unknown): origin is Origin {
	if (typeof origin !== 'object' || origin === null) return false
	const o = origin as Record<string, unknown>
	const kb = o.kb as Record<string, unknown> | null
	return (
		Object.keys(o).every((key) => ORIGIN_FIELDS.has(key)) &&
		isVolumePath(o.workspace) &&
		(kb === null ||
			(typeof kb === 'object' &&
				Object.keys(kb).every((key) => key === 'path' || key === 'name') &&
				isVolumePath(kb.path))) &&
		invalidOrigin(o as Origin) === undefined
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

const OBSERVE_FIELDS = new Set(['type', 'id', 'text', 'origin'])

/** `message` as a request, or undefined when it is not one. */
export function asRequest(message: unknown): Request | undefined {
	if (typeof message !== 'object' || message === null) return undefined
	const m = message as Record<string, unknown>
	const optional = (key: string, type: string) => m[key] === undefined || typeof m[key] === type
	switch (m.type) {
		case 'ask':
			return typeof m.id === 'string' &&
				typeof m.text === 'string' &&
				isOrigin(m.origin) &&
				optional('context', 'string') &&
				optional('steer', 'boolean') &&
				optional('stream', 'boolean')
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
				isOrigin(m.origin)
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
		case 'watch':
		case 'abort':
		case 'status':
		case 'restart':
			return m as Request
	}
	return undefined
}

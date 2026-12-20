import {
	type ConversationId,
	type EntryId,
	InboxDoc,
	LiveDoc,
	type SubmissionId,
	type SubmissionRecord,
	type Tx
} from '@earendil-works/pi-durable'
import type { Origin } from './types.ts'

/** What an ask's or observation's entry holds of where it came from, and whether it steered. */
type InputData = { origin?: Origin; cwd?: string; steer?: true } | undefined

/**
 * The origin in an input's entry data; one from before origins holds only its cwd. A copy, so
 * it outlives the commit it was read in, also from a queued input's document.
 */
export function originOf(data: unknown): Origin | undefined {
	const input = data as InputData
	const origin = input?.origin ?? (input?.cwd === undefined ? undefined : { cwd: input.cwd })
	return origin && JSON.parse(JSON.stringify(origin))
}

/** A normalized absolute path: `/`, or `/a/b` with no empty, `.` or `..` part. */
export function isVolumePath(path: unknown): path is string {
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

/** A short label of one line for the header: no control characters and no brackets. */
const LABEL = /^[^\p{Cc}[\]]{1,40}$/u

/** Why `origin` is no origin, or undefined when it is one; it may come from JSON. */
export function invalidOrigin(origin: Origin): string | undefined {
	if (!isVolumePath(origin.cwd)) return `cwd ${JSON.stringify(origin.cwd)} is no Volume path`
	if (origin.file !== undefined && !isVolumePath(origin.file))
		return `file ${JSON.stringify(origin.file)} is no Volume path`
	if (origin.workspace !== undefined && (typeof origin.workspace !== 'string' || !origin.workspace))
		return 'the workspace has no name'
	if (origin.from !== undefined && !(typeof origin.from === 'string' && LABEL.test(origin.from)))
		return `from ${JSON.stringify(origin.from)} is not a short label of one line`
	const { kb } = origin
	if (kb === undefined || kb === null) return undefined
	if (typeof kb.path !== 'string' || kb.path === '') return 'the KB has no path'
	if (kb.name !== undefined && (typeof kb.name !== 'string' || kb.name === ''))
		return 'the KB name is empty'
}

/** What a turn acts on: the workspace, the directory in it and the KB, without labels. */
function binding(origin: Origin | undefined) {
	return JSON.stringify([origin?.workspace, origin?.cwd ?? '/', origin?.kb?.path ?? null])
}

/** Whether a turn from `a` acts where one from `b` does. */
export function sameBinding(a: Origin | undefined, b: Origin | undefined): boolean {
	return binding(a) === binding(b)
}

/** `origin` in words, for an error: where its workspace and directory are. */
export function describeOrigin(origin: Origin | undefined): string {
	const { workspace, cwd = '/', kb } = origin ?? {}
	const where = workspace === undefined ? cwd : cwd === '/' ? workspace : `${workspace}${cwd}`
	return `${where}${kb ? ` with the KB ${kb.name ?? kb.path}` : kb === null ? ' without a KB' : ''}`
}

/**
 * The line the model reads above an input, so it can tell where "here" is: what sent it, the
 * workspace, from `~` when under `home`, and its file or directory there, as
 * `[Emacs · ~/dev/justfiles · packages/ghost/ghost.ts]`.
 */
export function locationHeader(origin: Origin, home?: string): string {
	const { from, workspace, cwd, file } = origin
	const place =
		workspace !== undefined && home && (workspace === home || workspace.startsWith(`${home}/`))
			? `~${workspace.slice(home.length)}`
			: workspace
	const at = file ?? (cwd === '/' ? undefined : `${cwd}/`)
	// Within a named workspace a path reads from its root; alone, as the Volume path it is.
	const within = at === undefined ? undefined : place === undefined ? at : at.slice(1)
	const parts = [from, place, within].filter((part) => part !== undefined).map(oneLine)
	return `[${parts.length === 0 ? '/' : parts.join(' · ')}]`
}

/** `text` on one line: a path may hold line breaks and other control characters, shown escaped. */
function oneLine(text: string): string {
	return text.replace(
		/[\p{Cc}\u2028\u2029]/gu,
		(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
	)
}

/** Reads an input's submission and entry: a commit's `Tx`, or the storage outside one. */
type InputReader = {
	submission(id: SubmissionId): Promise<SubmissionRecord | undefined>
	entry(id: EntryId): Promise<{ data?: unknown } | undefined>
}

/**
 * Where a run of `inputs` acts: the origin of the input it was started for. A run starts for
 * one follow-up at most, which a steer still queued when the run before ended can join; a steer
 * placed later joins only from the same place. Without a follow-up, its first input's.
 */
export async function runOrigin(
	read: InputReader,
	inputs: readonly SubmissionId[]
): Promise<Origin> {
	const data: InputData[] = []
	for (const id of inputs) {
		const input = await read.submission(id)
		if (input?.type === 'input' && input.entry !== undefined)
			data.push((await read.entry(input.entry))?.data as InputData)
	}
	if (data.length === 0) throw new Error('Missing active input')
	return originOf(data.findLast((input) => !input?.steer) ?? data[0]) ?? { cwd: '/' }
}

/** The running turn: its first input, which names it while it runs, and where it acts. */
export async function turnOf(
	tx: Tx,
	conversationId: ConversationId
): Promise<{ run: string; origin: Origin }> {
	const inputs = (await tx.doc(LiveDoc, conversationId)).run?.inputs ?? []
	return { run: String(inputs[0]), origin: await runOrigin(tx, inputs) }
}

/** Where the running turn acts. */
export async function turnOrigin(tx: Tx, conversationId: ConversationId): Promise<Origin> {
	return (await turnOf(tx, conversationId)).origin
}

/**
 * Why a steer from `origin` may not join: the running turn, or an input queued for the next,
 * acts elsewhere. Undefined when it may.
 */
export async function steerRefusal(
	tx: Tx,
	conversationId: ConversationId,
	origin: Origin | undefined
): Promise<string | undefined> {
	const places: (Origin | undefined)[] = []
	if ((await tx.doc(LiveDoc, conversationId)).run) places.push(await turnOrigin(tx, conversationId))
	for (const item of (await tx.doc(InboxDoc, conversationId)).items)
		if (item.mode !== 'write') places.push(originOf(item.entry?.data))
	const elsewhere = places.findIndex((place) => !sameBinding(place, origin))
	if (elsewhere < 0) return undefined
	return `A steer joins the turn under way, which acts in ${describeOrigin(places[elsewhere])}, not ${describeOrigin(origin)}. Send it as a follow-up instead.`
}

/**
 * Make each steer still queued from somewhere other than `origin` an ordinary follow-up. Pi
 * places a steer still queued when a run ends together with the next follow-up, in one turn;
 * as a follow-up it takes a turn of its own, ahead of the one from `origin`.
 */
export async function demoteSteersElsewhere(
	tx: Tx,
	conversationId: ConversationId,
	origin: Origin | undefined
): Promise<void> {
	for (const item of (await tx.doc(InboxDoc, conversationId)).items)
		if (item.mode === 'steer' && !sameBinding(originOf(item.entry?.data), origin))
			item.mode = 'followUp'
}

/**
 * Where the input `record` was submitted from, queued or placed: the Volume's root for one sent
 * without an origin. Undefined when that is lost, as for an input withdrawn from the queue.
 */
export async function submittedOrigin(
	tx: Tx,
	conversationId: ConversationId,
	record: SubmissionRecord
): Promise<Origin | undefined> {
	if (record.type !== 'input') return undefined
	if (record.entry !== undefined)
		return originOf((await tx.entry(record.entry))?.data) ?? { cwd: '/' }
	const queued = (await tx.doc(InboxDoc, conversationId)).items.find(
		(item) => item.id === record.id
	)
	if (queued === undefined || queued.mode === 'write') return undefined
	return originOf(queued.entry?.data) ?? { cwd: '/' }
}

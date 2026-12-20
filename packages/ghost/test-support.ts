import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall
} from '@earendil-works/pi-ai'
import { type Volume, volume } from '@justfiles/fs'
import { memStore } from '@justfiles/fs/mem'
import { afterEach, beforeEach, expect } from 'vitest'
import { openRotating } from './ghost.ts'
import {
	type Ghost,
	type GhostSettings,
	openGhost,
	type Tool,
	type TranscriptEvent
} from './index.ts'
import { openNodeSqliteState } from './state/node-sqlite.ts'
import type { StateDatabase } from './types.ts'

export function gate() {
	let resolve!: () => void
	const wait = new Promise<void>((done) => {
		resolve = done
	})
	return { wait, resolve }
}

let dir: string | undefined

export function stateFile(name = 'state.sqlite') {
	dir ??= mkdtempSync(join(tmpdir(), 'ghost-'))
	return join(dir, name)
}

export let faux: ReturnType<typeof fauxProvider>
export let models: ReturnType<typeof createModels>
export const open: Ghost[] = []

beforeEach(() => {
	faux = fauxProvider()
	models = createModels()
	models.setProvider(faux.provider)
})

afterEach(async () => {
	for (const ghost of open.splice(0)) await ghost.close().catch(() => {})
	if (dir) await rm(dir, { recursive: true, force: true })
	dir = undefined
})

export async function openOn(
	path: string,
	tools?: Tool[],
	world: Volume = volume(memStore()),
	settings: GhostSettings = {},
	shell = TEST_SHELL
): Promise<Ghost> {
	const ghost = await openGhost(
		depsOn(await openNodeSqliteState(path), world, tools, settings, shell)
	)
	open.push(ghost)
	return ghost
}

/** A ghost on `state` that rotates it past `maxBytes`. */
export async function openBounded(
	state: StateDatabase,
	world: Volume,
	maxBytes: number,
	settings: GhostSettings = {}
) {
	const ghost = await openRotating(depsOn(state, world, undefined, settings), maxBytes)
	open.push(ghost)
	return ghost
}

export async function rotateAndReopen(path: string, world = volume(memStore())) {
	const ghost = await openBounded(await openNodeSqliteState(path), world, 0)
	await ghost.newSession()
	const { session } = snapshotOf(ghost).transcript
	await ghost.close()
	const reopened = await openOn(path, undefined, world)
	expect(snapshotOf(reopened).transcript).toMatchObject({ session, entries: [] })
	return reopened
}

const TEST_SHELL = { id: 'test', name: 'Test', kind: 'test' }

export function depsOn(
	state: StateDatabase,
	world: Volume,
	tools?: Tool[],
	settings: GhostSettings = {},
	shell = TEST_SHELL
) {
	return {
		volume: world,
		state,
		models,
		shell,
		tools,
		settings: { model: { provider: 'faux', modelId: 'faux-1' }, ...settings }
	}
}

export function record(ghost: Ghost): TranscriptEvent[] {
	const events: TranscriptEvent[] = []
	ghost.watch((event) => events.push(event))
	return events
}

export const enc = (text: string) => new TextEncoder().encode(text)
export const dec = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

/** The model calls `name` with `args`, one tool round per call. */
export function calls(...rounds: [name: string, args: Parameters<typeof fauxToolCall>[1]][]) {
	return rounds.map(([name, args]) =>
		fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' })
	)
}

export function toolResults(ghost: Ghost) {
	return snapshotOf(ghost).transcript.entries.flatMap((entry) =>
		entry.kind === 'tool' ? [entry] : []
	)
}

export function snapshotOf(ghost: Ghost) {
	let snapshot: TranscriptEvent | undefined
	ghost.watch((event) => {
		snapshot ??= event
	})()
	if (snapshot?.type !== 'snapshot') throw new Error('watch did not start with a snapshot')
	return snapshot
}

export async function put(world: Volume, path: string, text: string) {
	await world.mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true })
	await world.writeFile(path, enc(text))
}

export const today = () => new Date().toISOString().slice(0, 10)

/** The session transcripts of `shell` in a home, by file name, each as its text. */
export async function sessionsOf(
	home: Volume,
	agent = 'main',
	shell = 'test'
): Promise<Record<string, string>> {
	const dir = `/agents/${agent}/shells/${shell}`
	if (!(await home.exists(dir))) return {}
	const files: Record<string, string> = {}
	for (const { name } of await home.readdir(dir))
		if (name.endsWith('.jsonl')) files[name] = dec(await home.readFile(`${dir}/${name}`))
	return files
}

/** The one session transcript of `shell` in a home, as its text. */
export async function sessionOf(home: Volume, agent = 'main', shell = 'test'): Promise<string> {
	const texts = Object.values(await sessionsOf(home, agent, shell))
	expect(texts).toHaveLength(1)
	return texts[0] as string
}

export async function dailyOf(world: Volume, day: string) {
	return dec(await world.readFile(`/.ghost/daily/${day}.test.md`))
}

/** A request's system prompt: every section in effect, in order. */
export function systemPrompt(context: { messages: readonly object[] }): string {
	return Object.values(sectionsOf(context)).join('\n\n')
}

/** A request's prompt sections in effect, by key, in order. */
export function sectionsOf(context: { messages: readonly object[] }): Record<string, string> {
	const sections: Record<string, string> = {}
	for (const message of context.messages as { role: string; sections?: Record<string, string> }[])
		if (message.role === 'system') Object.assign(sections, message.sections)
	return sections
}

/** Answer every request with 'ok', keeping its system prompt. */
export function capturePrompts(): string[] {
	const prompts: string[] = []
	faux.setResponses([
		(context) => {
			prompts.push(systemPrompt(context))
			return fauxAssistantMessage('ok')
		}
	])
	return prompts
}

/** A shell tool named `name` that keeps what each call got. */
export function shellTool(name: string) {
	const got: { params: unknown; cwd: string }[] = []
	const tool: Tool = {
		name,
		description: `The shell's ${name}.`,
		parameters: { type: 'object', properties: {} },
		execute: async (params, { cwd }) => {
			got.push({ params, cwd })
			return { text: `shell ${name} in ${cwd}` }
		}
	}
	return { tool, got }
}

export async function tables(state: StateDatabase): Promise<string[]> {
	const rows = await state.all<{ name: string }>(
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%'"
	)
	return rows.map((row) => row.name)
}

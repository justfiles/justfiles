import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	type AssistantMessage,
	fauxAssistantMessage,
	type fauxProvider,
	fauxToolCall
} from '@earendil-works/pi-ai'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { connect, exchange } from './client.ts'
import * as daemon from './daemon.ts'
import { main } from './main.ts'
import { socketPath } from './paths.ts'
import type { Reply } from './protocol.ts'
import { type Selection, selection } from './selection.ts'

// The daemon's model is a scripted one, under the provider and model id the shell asks for.
const model = vi.hoisted(() => ({ faux: undefined as unknown as ReturnType<typeof fauxProvider> }))
vi.mock('@earendil-works/pi-ai/providers/openai', async () => {
	const { fauxProvider } = await import('@earendil-works/pi-ai')
	model.faux = fauxProvider({
		provider: 'openai',
		api: 'faux-openai',
		models: [{ id: 'gpt-6.1-sol' }]
	})
	return { openaiProvider: () => model.faux.provider }
})
vi.mock('@earendil-works/pi-ai/providers/openai-codex', async () => {
	const { fauxProvider } = await import('@earendil-works/pi-ai')
	return {
		openaiCodexProvider: () =>
			fauxProvider({ provider: 'openai-codex', api: 'faux-codex' }).provider
	}
})

const BIN = join(import.meta.dirname, 'bin.ts')
const SHELL = '3f0c5b1e-7a2d-4c69-9e1b-2d4f6a8c0e11'
const KEN_NOTE = 'ken: the build lacks config.h'
const JUSTFILES_NOTE = 'justfiles: config.h is generated'
const OLD_DAY = '2025-01-07'

let dir: string
let base: string
let home: string
let ken: string
let justfiles: string
let kb: string
const stops = new Map<string, AbortController>()

beforeAll(async () => {
	// A Unix socket's path has room for about 100 bytes; the runtime directory adds 32.
	const temp = process.platform === 'darwin' ? '/tmp' : tmpdir()
	dir = await realpath(await mkdtemp(join(temp, 'ghost-shared-')))
	base = join(dir, 'shell')
	home = join(dir, 'home')
	ken = join(dir, 'ken')
	justfiles = join(dir, 'justfiles')
	kb = join(dir, 'kb')
	for (const path of [base, home, ken, justfiles, kb]) await mkdir(path)
	await writeFile(join(ken, 'note.md'), KEN_NOTE)
	await writeFile(join(justfiles, 'note.md'), JUSTFILES_NOTE)
	// Credentials stay in this test's shell directory, never the user's.
	await writeFile(join(base, 'settings.json'), JSON.stringify({ root: dir }))
	await writeFile(
		join(base, 'shell.json'),
		JSON.stringify({ id: SHELL, name: 'Test', kind: 'test' })
	)
	await writeFile(
		join(home, 'settings.json'),
		JSON.stringify({
			kbs: { notes: kb },
			workspaces: { [ken]: 'notes' },
			timeZone: 'UTC',
			dayBoundary: false
		})
	)
	vi.stubEnv('SHELL', '/bin/sh')
	vi.stubEnv('PATH', process.env.PATH)
	// Each daemon this test starts stops when it says so, not when it has been idle a while.
	const serve = daemon.serve
	vi.spyOn(daemon, 'serve').mockImplementation((ghost, path, opts = {}) => {
		const stop = new AbortController()
		stops.set(path, stop)
		const signals = [stop.signal, ...(opts.signal ? [opts.signal] : [])]
		return serve(ghost, path, { ...opts, signal: AbortSignal.any(signals) })
	})
})

afterAll(async () => {
	vi.restoreAllMocks()
	vi.unstubAllEnvs()
	await rm(dir, { recursive: true, force: true })
})

/** The selection a client in `cwd` makes, with `args` its selection flags. */
const selected = (cwd: string, options: { agent?: string } = {}) =>
	selection(options, { GHOST_HOME: home, GHOST_WORKSPACE: cwd }, base)

/** The daemon of `selection`, started in this process, and how to stop it. */
async function start(selection: Selection) {
	let failed: unknown
	const running = main(selection).catch((error: unknown) => {
		failed = error
	})
	const path = socketPath(selection.runtime)
	for (;;) {
		if (failed !== undefined) throw failed
		const socket = await connect(path).catch(() => undefined)
		if (socket !== undefined) {
			socket.destroy()
			break
		}
		await new Promise((resolve) => setTimeout(resolve, 20))
	}
	return async () => {
		stops.get(path)?.abort()
		await running
		if (failed !== undefined) throw failed
	}
}

/** The CLI, run as a client would from `cwd`, with nothing of this process's selection. */
function cli(cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}) {
	const env: NodeJS.ProcessEnv = { ...process.env, GHOST_HOME: home, GHOST_SHELL_DIR: base }
	for (const name of ['GHOST_AGENT', 'GHOST_WORKSPACE', 'GHOST_KB', 'GHOST_KB_ID']) delete env[name]
	Object.assign(env, extra)
	const child = spawn(process.execPath, [BIN, ...args], { cwd, env })
	let stdout = ''
	let stderr = ''
	child.stdout.setEncoding('utf8').on('data', (chunk) => {
		stdout += chunk
	})
	child.stderr.setEncoding('utf8').on('data', (chunk) => {
		stderr += chunk
	})
	const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) =>
		child.on('close', (code) => resolve({ code, stdout, stderr }))
	)
	return { child, done, out: () => stdout }
}

/** The text of the newest tool result the model was shown. */
function lastResult(context: { messages: { role: string }[] }): string {
	return JSON.stringify(context.messages.filter((m) => m.role === 'toolResult').at(-1) ?? '')
}

/** A turn that reads `note.md` where it acts, then says what it found. */
function readsNote(seen: string[]) {
	return [
		(context: object): AssistantMessage => {
			seen.push(JSON.stringify(context))
			return fauxAssistantMessage(fauxToolCall('read', { path: 'note.md' }), {
				stopReason: 'toolUse'
			})
		},
		(context: { messages: { role: string }[] }): AssistantMessage => {
			const read = lastResult(context)
			const found = [KEN_NOTE, JUSTFILES_NOTE].find((note) => read.includes(note))
			return fauxAssistantMessage(`Read: ${found ?? 'nothing'}`)
		}
	]
}

/** The files in this shell's directory of `agent`, its session transcripts. */
async function shellFiles(agent = 'main') {
	// A busy-state change publishes shell.json by atomic rename after the reply.
	return vi.waitFor(async () => {
		const names = await readdir(join(home, 'agents', agent, 'shells', SHELL)).catch(() => [])
		expect(names.some((name) => /^shell\.json\.[a-f0-9]+\.tmp$/.test(name))).toBe(false)
		return names.filter((name) => name !== 'shell.json').sort()
	})
}

it('answers clients in two roots in one conversation, across a restart and an upgrade', async () => {
	const hash = (...parts: (string | undefined)[]) =>
		createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24)
	// An older installation: a daemon per workspace and KB, its notes and transcripts by task.
	const task = hash(ken, kb)
	const oldState = join(base, hash(home, 'main', task), 'state.sqlite')
	const oldNotes = join(home, 'agents', 'main', 'daily', task, `${OLD_DAY}.${SHELL}.md`)
	const oldTranscript = join(home, 'agents', 'main', 'transcripts', task, SHELL, `${OLD_DAY}.jsonl`)
	const oldEntry = {
		id: 1,
		kind: 'user',
		text: 'Why is the old Ken build red?',
		at: `${OLD_DAY}T09:00:00.000Z`
	}
	const old = {
		[oldState]: 'an older conversation, queued work and all',
		[oldNotes]: '- The Ken build broke on a missing header.\n',
		[oldTranscript]: `${JSON.stringify(oldEntry)}\n`
	}
	for (const [path, text] of Object.entries(old)) {
		await mkdir(join(path, '..'), { recursive: true })
		await writeFile(path, text)
	}

	// Both roots, with and without a KB, name one conversation and differ only in origin.
	const contexts = await Promise.all(
		[ken, justfiles].map(async (cwd) => JSON.parse((await cli(cwd, ['context']).done).stdout))
	)
	expect(contexts.map((c) => c.runtime)).toEqual([selected(ken).runtime, selected(ken).runtime])
	expect(contexts.map((c) => c.origin)).toEqual([
		{ workspace: ken, cwd: '/', kb: { path: kb, name: 'notes' } },
		{ workspace: justfiles, cwd: '/', kb: null }
	])
	expect(selected(ken).runtime).not.toBe(join(oldState, '..'))

	const faux = model.faux
	const seen: string[] = []
	faux.setResponses([...readsNote(seen), ...readsNote(seen)])
	// Started by a client in Ken, as Emacs would start it, with Ken's workspace and KB set.
	vi.stubEnv('GHOST_WORKSPACE', ken)
	vi.stubEnv('GHOST_KB', kb)
	let stop = await start(selected(ken))
	const watch = cli(ken, ['watch', '--json'])
	await vi.waitFor(() => expect(watch.out()).toContain('"snapshot"'))

	const first = await cli(ken, ['ask', 'Why did the build fail?']).done
	expect(first).toMatchObject({ code: 0, stdout: `Read: ${KEN_NOTE}\n` })
	// The follow-up from the other root, before any notes are taken, sees the first answer.
	const second = await cli(justfiles, ['ask', 'Could that happen here?']).done
	expect(second).toMatchObject({ code: 0, stdout: `Read: ${JUSTFILES_NOTE}\n` })
	expect(seen[1]).toContain(`Read: ${KEN_NOTE}`)
	expect(seen[1]).toContain(justfiles)
	// Two turns of two calls each: no summary, notes or reset between them.
	expect(faux.state.callCount).toBe(4)
	expect(seen[0]).not.toContain('old Ken build')

	// One watch saw both exchanges in one session.
	await vi.waitFor(() => expect(watch.out().match(/"kind":"assistant"/g)?.length).toBe(4))
	watch.child.kill()
	const events = watch
		.out()
		.trim()
		.split('\n')
		.map((line) => JSON.parse(line) as Reply)
	expect(events.filter((e) => e.type === 'snapshot')).toHaveLength(1)
	const entries = events.flatMap((e) => (e.type === 'entry' ? [e.entry] : []))
	expect(entries.filter((e) => e.kind === 'user').map((e) => (e as { text: string }).text)).toEqual(
		['Why did the build fail?', 'Could that happen here?']
	)
	expect(entries.some((e) => e.kind === 'reset' || e.kind === 'compaction')).toBe(false)

	// The journal is untouched by a switch; one session file holds both exchanges.
	const [session, ...others] = await shellFiles()
	expect(others).toEqual([])
	expect(session).toMatch(/^\d{4}-\d{2}-\d{2}T\d{6}\.jsonl$/)

	// An old client, without an origin, is refused rather than sent anywhere.
	const socket = await connect(socketPath(selected(ken).runtime))
	if (socket === undefined) throw new Error('the daemon is gone')
	let refusal: Reply | undefined
	await exchange(socket, { type: 'ask', id: 'old', text: 'hi' } as never, (reply) => {
		refusal = reply
		return reply.type === 'error'
	})
	expect(refusal).toEqual({ type: 'error', message: 'not a request' })

	// A later turn's Bash, from Justfiles, gets nothing of the client that started the daemon.
	if (process.platform === 'darwin') {
		faux.setResponses([
			() =>
				fauxAssistantMessage(
					fauxToolCall('bash', {
						command: `printf '[%s|%s|%s]' "$GHOST_WORKSPACE" "$GHOST_KB" "$PWD"`
					}),
					{ stopReason: 'toolUse' }
				),
			(context) => fauxAssistantMessage(lastResult(context))
		])
		const shell = await cli(justfiles, ['ask', 'Where am I?']).done
		expect(shell.stdout).toContain(`[||${justfiles}]`)
	}

	// Another agent is another conversation, with its own files.
	const aliceSeen: string[] = []
	faux.setResponses(readsNote(aliceSeen))
	const stopAlice = await start(selected(ken, { agent: 'alice' }))
	try {
		const alice = await cli(justfiles, ['--agent', 'alice', 'ask', 'Anything new?']).done
		expect(alice).toMatchObject({ code: 0, stdout: `Read: ${JUSTFILES_NOTE}\n` })
		expect(aliceSeen[0]).not.toContain('Why did the build fail?')
		expect(await shellFiles('alice')).toHaveLength(1)
	} finally {
		await stopAlice()
	}
	// Another home is another conversation too.
	await mkdir(join(dir, 'home2'))
	const other = await cli(ken, ['context'], { GHOST_HOME: join(dir, 'home2') }).done
	expect(JSON.parse(other.stdout).runtime).not.toBe(selected(ken).runtime)

	// A restart resumes the same session and file, where old work is found by recall.
	await stop()
	stop = await start(selected(justfiles))
	const resumed: string[] = []
	faux.setResponses([
		(context) => {
			resumed.push(JSON.stringify(context))
			return fauxAssistantMessage(
				fauxToolCall('transcript', { action: 'search', query: 'old Ken build' }),
				{
					stopReason: 'toolUse'
				}
			)
		},
		(context) => fauxAssistantMessage(lastResult(context))
	])
	try {
		const third = await cli(justfiles, ['ask', 'Did this happen before?']).done
		expect(third.code).toBe(0)
		expect(resumed[0]).toContain(`Read: ${KEN_NOTE}`)
		expect(resumed[0]).toContain(`Read: ${JUSTFILES_NOTE}`)
		expect(third.stdout).toContain(`transcripts/${task}/${SHELL}/${OLD_DAY}.jsonl`)
		expect(third.stdout).toContain('Why is the old Ken build red?')
	} finally {
		await stop()
	}
	const said = await readFile(
		join(home, 'agents', 'main', 'shells', SHELL, session as string),
		'utf8'
	)
	for (const ask of [
		'Why did the build fail?',
		'Could that happen here?',
		'Did this happen before?'
	])
		expect(said.split(ask)).toHaveLength(2)
	expect(said).not.toContain('Anything new?')
	expect(await shellFiles()).toEqual([session])

	// A blank `ghost new` takes notes into this shell's journal, whichever root sent it.
	stop = await start(selected(ken))
	faux.setResponses([fauxAssistantMessage('- Ken lacks config.h; Justfiles generates it.')])
	try {
		expect((await cli(ken, ['new']).done).code).toBe(0)
	} finally {
		await stop()
	}
	const today = new Date().toISOString().slice(0, 10)
	expect(await shellFiles()).toEqual([session])
	const journal = await readFile(
		join(home, 'agents', 'main', 'daily', `${today}.${SHELL}.md`),
		'utf8'
	)
	expect(journal).toContain('Ken lacks config.h; Justfiles generates it.')
	expect((await readdir(join(home, 'agents', 'main', 'daily'))).sort()).toEqual(
		[task, `${today}.${SHELL}.md`].sort()
	)

	// Starting again, as a second upgrade would, opens no fresh session; nothing old was touched.
	const before = await shellFiles()
	stop = await start(selected(justfiles))
	await stop()
	expect(await shellFiles()).toEqual(before)
	for (const [path, text] of Object.entries(old)) expect(await readFile(path, 'utf8')).toBe(text)
}, 60_000)

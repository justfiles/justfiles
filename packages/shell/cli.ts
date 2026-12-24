import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import type { AuthEvent, ThinkingLevel } from '@earendil-works/pi-ai'
import { agentName, dayInTz, readJournal, type TranscriptEntry } from '@justfiles/ghost'
import { connect, connectOrStart, exchange, Lost, retryLost } from './client.ts'
import { files } from './files.ts'
import { withHtml } from './html.ts'
import { initialize, readIdentity } from './identity.ts'
import { main } from './main.ts'
import { rulesFile, shellDir, socketPath, volumeCwd } from './paths.ts'
import { OBSERVATION_LIMIT, type Origin, type Reply, THINKING_LEVELS } from './protocol.ts'
import { conversation, requestOrigin, selection } from './selection.ts'
import { readSettings } from './settings.ts'

const USAGE = `usage:
  ghost [--agent ID] [--workspace DIR] [--kb NAME|DIR|-] COMMAND
  ghost context [--from NAME] [--file PATH]
  ghost journal [YYYY-MM-DD [YYYY-MM-DD]]
  ghost ask "<text>" [--from NAME] [--file PATH] [--context <text>] [--steer] [--json] [--reply-only]
  ghost observe [--from NAME] [--file PATH] [--json] [--id ID] < batch
  ghost quick "<text>" [--system <text>] [--model <id>] [--effort <level>] [--json [--html]]
  ghost watch [--json [--html]]
  ghost new [--handoff <text>]
  ghost abort
  ghost status
  ghost restart
  ghost name
  ghost login [--device]
  ghost init [--id ID] [--name NAME]
  ghost shell
  ghost serve`

/** The exit status of an observation turned away because the ghost was busy. */
const BUSY = 3

const OPTIONS = {
	agent: { type: 'string' },
	workspace: { type: 'string' },
	kb: { type: 'string' },
	json: { type: 'boolean' },
	html: { type: 'boolean' },
	steer: { type: 'boolean' },
	'reply-only': { type: 'boolean' },
	system: { type: 'string' },
	model: { type: 'string' },
	effort: { type: 'string' },
	handoff: { type: 'string' },
	context: { type: 'string' },
	from: { type: 'string' },
	file: { type: 'string' },
	id: { type: 'string' },
	name: { type: 'string' },
	device: { type: 'boolean' }
} as const

async function run(argv: string[]): Promise<number> {
	const {
		values,
		positionals: [command, ...positionals]
	} = parseArgs({
		args: argv,
		allowPositionals: true,
		options: OPTIONS
	})
	if (command === 'shell' || command === 'init') {
		const flags = command === 'init' ? ['agent', 'id', 'name'] : []
		if (positionals.length || Object.keys(values).some((key) => !flags.includes(key))) {
			console.error(USAGE)
			return 2
		}
		const base = shellDir()
		const path = join(base, 'shell.json')
		const options = { id: values.id, name: values.name, interactive: process.stdin.isTTY }
		const shell =
			command === 'shell'
				? await readIdentity(base)
				: (await initialize(conversation(values), options)).shell
		if (!shell) throw new Error(`No identity at ${path}. Run ghost init to choose a shell ID.`)
		json({ ...shell, path })
		return 0
	}
	// The daemon serves every workspace and KB; a stale default of either must not stop it.
	if (command === 'serve') {
		await main(conversation(values))
		return 0
	}
	if (command === 'journal') {
		if (positionals.length > 2) throw new Error('Usage: ghost journal [YYYY-MM-DD [YYYY-MM-DD]]')
		const { home, agent, base, settings } = conversation(values)
		const from =
			positionals[0] ??
			dayInTz(
				new Date(),
				settings.timeZone ??
					readSettings(base).timeZone ??
					Intl.DateTimeFormat().resolvedOptions().timeZone
			)
		const entries = await readJournal(files(home), agent, from, positionals[1])
		const parts: string[] = []
		let previous: string | undefined
		for (const { day, time, name, origin, text } of entries) {
			if (day !== previous) parts.push(`## ${day}`)
			previous = day
			parts.push(`### ${[time, name, origin].filter(Boolean).join(' · ')}`, text)
		}
		console.log(parts.length ? parts.join('\n\n') : 'No journal entries.')
		return 0
	}
	const selected = selection(values)
	const { runtime: dir, home, agent, root } = selected
	// Keep serve on the same conversation when the client supplied flags.
	process.env.GHOST_HOME = home
	process.env.GHOST_AGENT = agent
	// With --html, each answer also comes as HTML, for a client that draws it.
	const print = (reply: Reply) => json(values.html ? withHtml(reply) : reply)
	switch (command) {
		case 'ask': {
			const text = positionals.join(' ')
			if (text === '') break

			const here = process.cwd()
			// The rules of where the ask is from join the context, the way Emacs names its file.
			const origin = here === root || volumeCwd(here, root) !== '/' ? here : root
			const rules = rulesFile(origin, undefined, root)
			const context = [
				...(values.context ? [values.context] : []),
				...(rules === undefined ? [] : [`the rules there are in ${where(rules, root)}`])
			].join('; ')
			const request = {
				type: 'ask' as const,
				id: randomUUID(),
				text,
				// Resolved here, once: a retry, the queue and the turn keep it.
				origin: requestOrigin(selected, here, values),
				...(context === '' ? {} : { context }),
				...(values['reply-only'] ? { stream: false } : {}),
				...(values.steer ? { steer: true } : {})
			}
			let printed = false
			return retryLost(async () => {
				if (printed) process.stdout.write('\n')
				printed = false
				let failed = false
				// Per connection: what streamed before a reconnect may be a fragment of the answer.
				const show = printer({ echo: false })
				let ours = false
				await exchange(await connectOrStart(dir), request, (reply) => {
					if (reply.type === 'error' || (reply.type === 'settled' && reply.status === 'failed'))
						failed = true
					// JSON gets every message: a snapshot replaces the state, also mid-answer.
					if (values['reply-only'] && reply.type !== 'settled' && reply.type !== 'error')
						return false
					if (values.json) json(reply)
					else if (reply.type === 'snapshot') return false
					else if (reply.type === 'error') console.error(`ghost: ${reply.message}`)
					else if (reply.type !== 'settled') {
						// Inputs queued ahead of this one stream here too; show from this one on.
						if (
							reply.type === 'entry' &&
							reply.entry.kind === 'user' &&
							reply.entry.askId === request.id
						)
							ours = true
						else if (ours) printed = show(reply) !== '' || printed
					} else if (reply.status === 'failed') {
						console.error(`ghost: ${reply.failure.kind}: ${reply.failure.message}`)
						if (reply.failure.kind === 'auth') console.error('ghost: sign in with `ghost login`')
					}
					// Nothing streamed on this connection, as after a reconnect: show the whole answer.
					else if (!printed) process.stdout.write(`${reply.text}\n`)
					return reply.type === 'settled' || reply.type === 'error'
				})
				return failed ? 1 : 0
			})
		}
		case 'observe': {
			// Only the selection, the origin, --json and --id apply; another must not be silently dropped.
			const options = Object.keys(values).filter(
				(key) => !['agent', 'workspace', 'kb', 'from', 'file', 'json', 'id'].includes(key)
			)
			// With --json every outcome is one line on stdout, a local refusal too.
			const refuse = (message: string, code: number) => {
				if (values.json) json({ type: 'error', message })
				else console.error(`ghost: ${message}`)
				return code
			}
			if (options.length > 0 || positionals.length > 0)
				return refuse('observe takes only --from, --file, --json, --id and the selection flags', 2)
			if (values.id === '') return refuse('--id names the batch; it cannot be empty', 2)
			let origin: Origin
			try {
				origin = requestOrigin(selected, process.cwd(), values)
			} catch (error) {
				return refuse(error instanceof Error ? error.message : String(error), 2)
			}
			if (process.stdin.isTTY) return refuse('observe reads a batch of activity on stdin', 2)
			const text = await stdin(OBSERVATION_LIMIT)
			if (text === undefined) return refuse('an observation batch must be UTF-8', 2)
			if (text.trim() === '') return refuse('observe reads a batch of activity on stdin', 2)
			if (text.length > OBSERVATION_LIMIT)
				return refuse(`an observation holds at most ${OBSERVATION_LIMIT} characters`, 2)
			const request = {
				type: 'observe' as const,
				// A client that sends a batch again itself names it, so it is still observed once.
				id: values.id ?? randomUUID(),
				text,
				origin
			}
			return retryLost(async () => {
				let code = 1
				await exchange(await connectOrStart(dir), request, (reply) => {
					if (reply.type !== 'observed' && reply.type !== 'error') return false
					// A daemon from before `observe` refuses it as an unknown request: a failure.
					if (values.json) json(reply)
					else if (reply.type === 'error') console.error(`ghost: ${reply.message}`)
					else if (reply.status === 'remark') process.stdout.write(`${reply.text}\n`)
					else if (reply.status === 'busy') console.error('ghost: busy')
					else if (reply.status === 'failed')
						console.error(`ghost: ${reply.failure.kind}: ${reply.failure.message}`)
					if (reply.type === 'observed')
						code = reply.status === 'busy' ? BUSY : reply.status === 'failed' ? 1 : 0
					return true
				})
				return code
			})
		}
		case 'quick': {
			const text = positionals.join(' ')
			const effort = values.effort as ThinkingLevel | undefined
			if (text === '') break
			if (effort !== undefined && !THINKING_LEVELS.includes(effort)) {
				console.error(`ghost: --effort is one of ${THINKING_LEVELS.join(', ')}`)
				return 2
			}
			const request = {
				type: 'quick' as const,
				text,
				...(values.system === undefined ? {} : { system: values.system }),
				...(values.model === undefined ? {} : { model: values.model }),
				...(effort === undefined ? {} : { effort })
			}
			let failed = false
			await exchange(await connectOrStart(dir), request, (reply) => {
				if (reply.type !== 'quick' && reply.type !== 'error') return false
				if (reply.type === 'error') failed = true
				if (values.json) print(reply)
				else if (reply.type === 'quick') process.stdout.write(`${reply.text}\n`)
				else console.error(`ghost: ${reply.message}`)
				return true
			})
			return failed ? 1 : 0
		}
		case 'watch': {
			const show = values.json ? print : printer({ echo: true })
			await exchange(await connectOrStart(dir), { type: 'watch' }, (reply) => {
				show(reply)
				return false
			})
			return 0
		}
		case 'new':
		case 'abort': {
			const request =
				command === 'abort'
					? { type: 'abort' as const }
					: {
							type: 'new' as const,
							...(values.handoff === undefined ? {} : { handoff: values.handoff })
						}
			let error: string | undefined
			await exchange(await connectOrStart(dir), request, (reply) => {
				if (reply.type === 'error') error = reply.message
				return reply.type === 'done' || reply.type === 'error'
			})
			if (error !== undefined) console.error(`ghost: ${error}`)
			return error === undefined ? 0 : 1
		}
		case 'login': {
			let error: string | undefined
			await exchange(
				await connectOrStart(dir),
				{ type: 'login', ...(values.device ? { device: true } : {}) },
				(reply) => {
					if (reply.type === 'auth') announce(reply.event)
					if (reply.type === 'error') error = reply.message
					return reply.type === 'error' || (reply.type === 'done' && reply.request === 'login')
				}
			)
			if (error !== undefined) console.error(`ghost: ${error}`)
			else console.log('Signed in.')
			return error === undefined ? 0 : 1
		}
		case 'status':
			await exchange(await connectOrStart(dir), { type: 'status' }, (reply) => {
				if (reply.type !== 'status') return false
				console.log(JSON.stringify(reply.status))
				return true
			})
			return 0
		case 'restart': {
			const running = await connect(socketPath(dir))
			let error: string | undefined
			if (running !== undefined)
				await exchange(running, { type: 'restart' }, (reply) => {
					if (reply.type === 'error') error = reply.message
					return reply.type === 'error'
				}).catch((lost: unknown) => {
					// The connection closes once the daemon takes no more clients, so the next is new.
					if (!(lost instanceof Lost)) throw lost
				})
			if (error !== undefined) {
				console.error(`ghost: ${error}`)
				return 1
			}
			const next = await connectOrStart(dir)
			next.end()
			console.log(running === undefined ? 'Started.' : 'Restarted.')
			return 0
		}
		case 'context': {
			const shellId = (await readIdentity(selected.base))?.id ?? null
			const historyDir = shellId && join(home, 'agents', agent, 'shells', shellId)
			// `home` and `agent` select the conversation, in `runtime`; `origin` is where a request
			// from here acts, as an ask or observation carries it.
			json({
				...selected,
				shellId,
				historyDir,
				origin: requestOrigin(selected, process.cwd(), values)
			})
			return 0
		}
		case 'name': {
			console.log(await agentName(files(home), agent))
			return 0
		}
	}
	console.error(USAGE)
	return 2
}

/**
 * Stdin as UTF-8, read no further than just past `limit` characters; undefined when it is not
 * UTF-8, which must not reach the model altered.
 */
async function stdin(limit: number): Promise<string | undefined> {
	const decoder = new TextDecoder('utf-8', { fatal: true })
	let text = ''
	try {
		for await (const chunk of process.stdin) {
			text += decoder.decode(chunk, { stream: true })
			if (text.length > limit) return text
		}
		return text + decoder.decode()
	} catch (error) {
		// The decoder's refusal; a failed read is an error of its own.
		if (error instanceof TypeError) return undefined
		throw error
	}
}

/** A real path as the ghost reaches it: its Volume path, else its path on this machine. */
function where(path: string, root: string): string {
	const volumePath = volumeCwd(path, root)
	return volumePath === '/' ? `${path} (on this machine, outside the Volume)` : volumePath
}

/** A login step for the person signing in; the sign-in page opens in their browser. */
function announce(event: AuthEvent): void {
	switch (event.type) {
		case 'auth_url':
			console.log(`Sign in at ${event.url}`)
			spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [event.url], {
				detached: true,
				stdio: 'ignore'
			})
				.on('error', () => {})
				.unref()
			return
		case 'device_code':
			console.log(`Open ${event.verificationUri} and enter ${event.userCode}`)
			return
		case 'info':
		case 'progress':
			console.log(event.message)
	}
}

function json(message: object): void {
	process.stdout.write(`${JSON.stringify(message)}\n`)
}

/**
 * The transcript as text for a person: answers on stdout as they stream, tool calls on
 * stderr. With `echo`, the user's inputs too. Returns what it wrote to stdout.
 */
function printer({ echo }: { echo: boolean }) {
	let streamed = false
	const out = (text: string) => {
		process.stdout.write(text)
		return text
	}
	const entry = (entry: TranscriptEntry): string => {
		switch (entry.kind) {
			case 'user':
				return echo ? out(`› ${entry.text}\n`) : ''
			case 'assistant': {
				const text = streamed ? '\n' : entry.text === '' ? '' : `${entry.text}\n`
				streamed = false
				if (entry.error !== undefined) console.error(`ghost: ${entry.error}`)
				return out(text)
			}
			case 'reset':
				return echo ? out('— new session\n') : ''
			case 'compaction':
				return echo ? out('— compacted\n') : ''
			case 'tool':
				return ''
		}
	}
	return (event: Reply): string => {
		switch (event.type) {
			case 'snapshot': {
				let written = event.transcript.entries.map(entry).join('')
				if (event.transcript.partial) {
					written += out(event.transcript.partial)
					streamed = true
				}
				return written
			}
			case 'entry':
				return entry(event.entry)
			case 'text':
				streamed = true
				return out(event.delta)
			case 'tool': {
				const args = JSON.stringify(event.args)
				console.error(`· ${event.name} ${args.length > 120 ? `${args.slice(0, 119)}…` : args}`)
				return ''
			}
		}
		return ''
	}
}

/** Whether `argv` asks for `observe --json`, whose every outcome is one line of JSON. */
function observesInJson(argv: string[]): boolean {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		strict: false,
		options: OPTIONS
	})
	return positionals[0] === 'observe' && values.json === true
}

const argv = process.argv.slice(2)
run(argv).then(
	(code) => {
		process.exitCode = code
	},
	(error: unknown) => {
		const message = error instanceof Error ? error.message : String(error)
		if (observesInJson(argv)) json({ type: 'error', message })
		else console.error(`ghost: ${message}`)
		process.exitCode = 1
	}
)

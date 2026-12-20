import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rename,
	rm,
	symlink,
	writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { OutputBuffer } from '@earendil-works/chord/output'
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall
} from '@earendil-works/pi-ai'
import { type Ghost, type Origin, openGhost } from '@justfiles/ghost'
import { openNodeSqliteState } from '@justfiles/ghost/state/node-sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { deviceBinding } from './binding.ts'
import { files } from './files.ts'

describe('deviceBinding', () => {
	let base: string
	let privateRoot: string
	let justfiles: string
	let ken: string
	let work: string
	let ghost: Ghost | undefined

	beforeEach(async () => {
		base = await realpath(await mkdtemp(join(tmpdir(), 'ghost-bind-')))
		privateRoot = join(base, 'private')
		justfiles = join(base, 'justfiles')
		ken = join(base, 'ken')
		work = join(base, 'work')
		for (const dir of [privateRoot, justfiles, ken, work]) await mkdir(dir)
		await writeFile(join(privateRoot, 'credentials.json'), 'SECRET')
		await writeFile(join(justfiles, 'notes.md'), 'justfiles notes')
		await writeFile(join(ken, 'notes.md'), 'ken notes')
	})

	afterEach(async () => {
		await ghost?.close()
		ghost = undefined
		await rm(base, { recursive: true, force: true })
	})

	const origin = (workspace: string, kb: string | null = null): Origin & { workspace: string } => ({
		workspace,
		cwd: '/',
		kb: kb === null ? null : { path: kb }
	})

	it('serves two roots in one process, each turn its own files and KB', async () => {
		const faux = fauxProvider()
		const models = createModels()
		models.setProvider(faux.provider)
		const results: string[] = []
		const step =
			(name: string, args: Parameters<typeof fauxToolCall>[1]) =>
			(context: { messages: readonly { role: string; content?: unknown }[] }) => {
				const last = context.messages.at(-1)
				if (last?.role === 'toolResult') results.push(JSON.stringify(last.content))
				return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' })
			}
		const done =
			(text: string) => (context: { messages: readonly { role: string; content?: unknown }[] }) => {
				results.push(JSON.stringify(context.messages.at(-1)?.content))
				return fauxAssistantMessage(text)
			}
		const note = (content: string) => [
			step('read', { path: 'notes.md' }),
			step('write', { path: 'out.md', content }),
			done(`${content} done`)
		]
		faux.setResponses([
			...note('J'),
			...note('K'),
			step('recordFact', { path: '/facts.md', text: 'Justfiles uses pnpm.', source: 'the user' }),
			done('Recorded.')
		])
		await mkdir(join(base, 'home'))
		ghost = await openGhost({
			bind: deviceBinding(privateRoot),
			home: { volume: files(join(base, 'home'), privateRoot), agent: 'main' },
			state: await openNodeSqliteState(':memory:'),
			models,
			shell: { id: 'test', name: 'Test', kind: 'test' },
			settings: { model: { provider: 'faux', modelId: 'faux-1' } }
		})

		await ghost.ask('Note it.', { id: 'a', origin: origin(justfiles) })
		await ghost.ask('Note it here.', { id: 'b', origin: origin(ken) })
		await ghost.ask('Record it.', { id: 'c', origin: origin(justfiles, work) })

		expect(results[0]).toContain('justfiles notes')
		expect(results[2]).toContain('ken notes')
		expect(await readFile(join(justfiles, 'out.md'), 'utf8')).toBe('J')
		expect(await readFile(join(ken, 'out.md'), 'utf8')).toBe('K')
		expect(await readFile(join(work, 'facts.md'), 'utf8')).toBe(
			'- Justfiles uses pnpm. (source: the user)\n'
		)
	})

	it('refuses a root that is gone and keeps credentials out of reach', async () => {
		const bind = deviceBinding(privateRoot)
		await expect(bind.open(origin(join(base, 'gone')))).rejects.toThrow(
			`The workspace ${join(base, 'gone')} is not there.`
		)
		await expect(bind.open(origin(privateRoot))).rejects.toThrow(/credential storage/)
		await expect(bind.open(origin(justfiles, join(privateRoot, 'kb')))).rejects.toThrow(
			/credential storage/
		)
		// A root above the credentials denies them by their place in it.
		const above = await bind.open(origin(base))
		try {
			expect(above.deny).toEqual(['/private'])
		} finally {
			await above.release?.()
		}
	})

	it('runs Bash in the root of each binding', async () => {
		const bind = deviceBinding(privateRoot)
		if (bind.bash === undefined) return
		const out: string[] = []
		for (const root of [justfiles, ken]) {
			const binding = await bind.open(origin(root))
			try {
				const output = new OutputBuffer({ maxBytes: 4096, maxLines: 20, retain: 'tail' })
				await binding.bash?.exec(
					'pwd; echo "$GHOST_VOLUME"; cat notes.md',
					{ cwd: '/', onOutput: (chunk) => output.push(chunk) },
					context
				)
				output.end()
				out.push(output.snapshot().text.trim())
			} finally {
				await binding.release?.()
			}
		}
		expect(out).toEqual([
			`${justfiles}\n${justfiles}\njustfiles notes`,
			`${ken}\n${ken}\nken notes`
		])
	})

	it('reaches a KB only through files, never recreating one that is gone', async () => {
		const binding = await deviceBinding(privateRoot).open(origin(justfiles, join(base, 'gone-kb')))
		try {
			await expect(binding.kb?.writeFile('/a.md', new TextEncoder().encode('x'))).rejects.toThrow()
		} finally {
			await binding.release?.()
		}
		await expect(readFile(join(base, 'gone-kb', 'a.md'))).rejects.toThrow()
	})

	it('refuses a KB reached through a link put in place of a folder above it', async () => {
		const team = join(base, 'team')
		await mkdir(join(team, 'kb'), { recursive: true })
		const binding = await deviceBinding(privateRoot).open(origin(justfiles, join(team, 'kb')))
		try {
			// The saved path now leads to another team's KB.
			await rename(team, join(base, 'team-old'))
			await mkdir(join(base, 'other', 'kb'), { recursive: true })
			await symlink(join(base, 'other'), team)
			await expect(
				binding.kb?.appendFile('/facts.md', new TextEncoder().encode('- x\n'))
			).rejects.toThrow(`${join(team, 'kb')} is not there`)
			await expect(readFile(join(base, 'other', 'kb', 'facts.md'))).rejects.toThrow()
		} finally {
			await binding.release?.()
		}
	})
})

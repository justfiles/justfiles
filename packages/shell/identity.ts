import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { FileType } from '@justfiles/fs/types'
import type { ShellRecord } from '@justfiles/ghost'
import { refuseCredentials } from './binding.ts'
import { files } from './files.ts'
import { exclusive } from './lock.ts'
import type { Conversation } from './selection.ts'
import { readSettings, volumeRoot } from './settings.ts'

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const RESERVED = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i

type Identity = ShellRecord & { uuid: string }
type Options = { id?: string; name?: string; interactive?: boolean }

function validate(shell: Identity): Identity {
	const { id, name, kind, uuid } = shell
	// Leave room in a portable filename for YYYY-MM-DD.<id>.md.
	if (
		typeof id !== 'string' ||
		!/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/i.test(id) ||
		id.length > 241 ||
		RESERVED.test(id)
	)
		throw new Error(
			'Invalid shell ID. Use letters, digits, underscores, hyphens or single internal dots, avoiding reserved device names.'
		)
	if (typeof name !== 'string' || !name.trim() || /[\r\n]/.test(name))
		throw new Error('Invalid shell name')
	if (typeof kind !== 'string' || !kind || typeof uuid !== 'string' || !UUID.test(uuid))
		throw new Error('Invalid installation in shell.json')
	return { id, name, kind, uuid }
}

/** Only the local record selects an installation. Before readable IDs its ID was the UUID. */
export async function readIdentity(base: string): Promise<Identity | undefined> {
	try {
		const shell = JSON.parse(await readFile(join(base, 'shell.json'), 'utf8'))
		return validate({ ...shell, uuid: shell.uuid ?? shell.id })
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
	}
}

async function choose({ id, name, interactive }: Options) {
	const kind = process.platform === 'darwin' ? 'mac' : process.platform
	const suggested = `${kind}-${randomUUID().slice(0, 6)}`
	const host = hostname()
	if (interactive && id === undefined && name === undefined) {
		const prompt = createInterface({ input: process.stdin, output: process.stderr })
		try {
			id = (await prompt.question(`Permanent shell ID [${suggested}]: `)).trim() || suggested
			name = (await prompt.question(`Display name [${host}]: `)).trim() || host
		} finally {
			prompt.close()
		}
	}
	return validate({ id: id ?? suggested, name: name ?? host, kind, uuid: randomUUID() })
}

/** `ghost init` and every daemon share this lock across homes and agents. */
export async function initialize(
	{ base, home, agent }: Pick<Conversation, 'base' | 'home' | 'agent'>,
	options: Options = {}
) {
	await mkdir(base, { recursive: true, mode: 0o700 })
	return exclusive(join(base, 'identity.lock'))(async () => {
		const saved = await readIdentity(base)
		if (saved && options.id !== undefined && options.id !== saved.id)
			throw new Error(`Shell ID ${saved.id} is permanent`)
		const shell = saved ?? (await choose(options))
		const json = `${JSON.stringify(shell, null, '\t')}\n`
		// Reuse existing sign-ins without moving or copying any credentials.
		const legacy = join(volumeRoot(readSettings(base)), 'private')
		const storage = existsSync(join(legacy, 'ghost', 'credentials.json'))
			? legacy
			: join(base, 'private')
		await mkdir(storage, { recursive: true, mode: 0o700 })
		const privateRoot = await realpath(storage)
		const refusal = refuseCredentials(privateRoot, home)
		if (refusal !== undefined) throw new Error(refusal)
		await mkdir(home, { recursive: true, mode: 0o700 })
		const volume = await claim(files(home, privateRoot), agent, shell, json)
		if (!saved) await writeFile(join(base, 'shell.json'), json, { flag: 'wx', mode: 0o600 })
		return { shell, volume, privateRoot }
	})
}

/** Claim this ID once in the selected agent. Other agents in this home can already know it. */
async function claim(
	volume: ReturnType<typeof files>,
	agent: string,
	shell: Identity,
	json: string
): Promise<ReturnType<typeof files>> {
	await volume.mkdir(`/agents/${agent}`, { recursive: true })
	const record = (who: string) => `/agents/${who}/shells/${shell.id}/shell.json`
	const path = record(agent)
	async function check(file: string) {
		const owner = JSON.parse(new TextDecoder().decode(await volume.readFile(file)))
		if (owner?.id !== shell.id || (owner.uuid ?? owner.id) !== shell.uuid)
			throw new Error(`Shell ID ${shell.id} belongs to another installation at ${file}`)
	}

	// Refuse a known owner even if this is the first start for a different agent.
	for (const { name, type } of await volume.readdir('/agents')) {
		if (type === FileType.Directory && name !== agent && (await volume.exists(record(name))))
			await check(record(name))
	}
	if (await volume.exists(path)) await check(path)
	else {
		await volume.mkdir(`/agents/${agent}/shells/${shell.id}`, { recursive: true })
		await volume.writeFile(path, new TextEncoder().encode(json), { exclusive: true })
	}

	// Sync can replace the owner after startup. Recheck before every history write.
	return {
		...volume,
		async appendFile(file, data) {
			await check(path)
			await volume.appendFile(file, data)
		},
		async writeFile(file, data, opts) {
			if (file !== path) {
				await check(path)
				return volume.writeFile(file, data, opts)
			}
			// Readers checking ownership must never see a half-written record.
			const temp = `${path}.${randomUUID().slice(0, 8)}.tmp`
			await volume.writeFile(temp, data, { exclusive: true })
			try {
				await check(path)
				await volume.rename(temp, path)
			} catch (error) {
				await volume.rm(temp, { force: true })
				throw error
			}
		}
	}
}

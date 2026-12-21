import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as daemon from './daemon.ts'
import { initialize, readIdentity } from './identity.ts'
import { main } from './main.ts'
import { conversation } from './selection.ts'

let dir: string
let base: string
let home: string
const selected = (agent = 'main') => ({ base, home, agent })
const history = (id: string, agent = 'main') => join(home, 'agents', agent, 'shells', id)

beforeEach(async () => {
	dir = await realpath(await mkdtemp(join(tmpdir(), 'ghost-identity-')))
	vi.stubEnv('HOME', dir)
	base = join(dir, 'local')
	home = join(dir, 'home')
})

afterEach(async () => {
	vi.restoreAllMocks()
	vi.unstubAllEnvs()
	await rm(dir, { recursive: true, force: true })
})

async function cli(...args: string[]) {
	const { stdout } = await promisify(execFile)(
		process.execPath,
		[join(import.meta.dirname, 'bin.ts'), ...args],
		{
			cwd: dir,
			env: { HOME: dir, GHOST_HOME: home, GHOST_SHELL_DIR: base }
		}
	)
	return JSON.parse(stdout)
}

it('inspects without setup, then reports one permanent identity across workspaces and agents', async () => {
	expect(await cli('context')).toMatchObject({ shellId: null, historyDir: null })
	await expect(cli('shell')).rejects.toThrow('ghost init')
	await expect(cli('init', '--model', 'unused')).rejects.toThrow('usage')
	expect(existsSync(base)).toBe(false)
	expect(existsSync(home)).toBe(false)
	const result = await cli('init', '--id', 'mbp', '--name', 'Work MacBook Pro')
	expect(result).toMatchObject({
		id: 'mbp',
		name: 'Work MacBook Pro',
		kind: expect.any(String),
		path: join(base, 'shell.json')
	})
	expect(await cli('shell')).toEqual(result)
	expect(await cli('init')).toEqual(result)
	await expect(cli('init', '--id', 'other')).rejects.toThrow('permanent')
	expect(await cli('context')).toMatchObject({ shellId: 'mbp', historyDir: history('mbp') })
	expect(await cli('--workspace', home, '--agent', 'ada', 'context')).toMatchObject({
		historyDir: history('mbp', 'ada'),
		root: home
	})
	expect(existsSync(history('mbp', 'ada'))).toBe(false)
	base = join(dir, 'elsewhere')
	expect(await cli('context')).toMatchObject({ shellId: null, historyDir: null })
	expect(existsSync(base)).toBe(false)
}, 20_000)

it('protects the credential directory during explicit setup', async () => {
	home = join(base, 'private')
	await expect(cli('init', '--id', 'mbp')).rejects.toThrow('credential storage')
	expect(await readIdentity(base)).toBeUndefined()
})

it('serializes concurrent automatic starts, reuses an ID in another home and keeps the original hostname', async () => {
	const [{ shell }, second] = await Promise.all([
		initialize(selected()),
		initialize(selected('ada'))
	])
	expect(second.shell).toEqual(shell)
	expect(shell.id).toMatch(/^[a-z0-9]+-[0-9a-f]{6}$/)
	expect(shell.name).toBe(hostname())
	expect(shell.uuid).toMatch(/^[0-9a-f-]{36}$/)
	home = join(dir, 'second-home')
	expect((await initialize(selected())).shell).toEqual(shell)
	await writeFile(join(base, 'shell.json'), JSON.stringify({ ...shell, name: 'Previous host' }))
	expect((await initialize(selected())).shell).toEqual({ ...shell, name: 'Previous host' })
})

it('rejects traversal, reserved device names and unsafe components without reserving an ID', async () => {
	for (const id of [
		'',
		'.',
		'..',
		'a/b',
		'a\\b',
		'a:b',
		'mbp ',
		'.hidden',
		'a.',
		'NUL',
		'cOn.txt',
		'COM1',
		'lpt9',
		'x'.repeat(242)
	])
		await expect(initialize(selected(), { id })).rejects.toThrow('Invalid shell ID')
	expect(await readIdentity(base)).toBeUndefined()
	expect(existsSync(home)).toBe(false)
})

it('refuses another installation before setup or a later append, reservation or publication', async () => {
	const { shell, volume } = await initialize(selected(), { id: 'mbp' })
	const record = join(history('mbp'), 'shell.json')
	expect(JSON.parse(await readFile(record, 'utf8'))).toEqual(shell)
	base = join(dir, 'another-shell')
	await expect(initialize(selected('ada'), { id: 'mbp' })).rejects.toThrow('another installation')
	expect(await readIdentity(base)).toBeUndefined()
	const other = JSON.stringify({ ...shell, uuid: randomUUID() })
	await writeFile(record, other)
	const path = '/agents/main/shells/mbp'
	const bytes = new Uint8Array([65])
	await expect(volume.writeFile(`${path}/shell.json`, bytes)).rejects.toThrow(
		'another installation'
	)
	await expect(
		volume.writeFile(`${path}/session.jsonl`, bytes, { exclusive: true })
	).rejects.toThrow('another installation')
	await expect(volume.appendFile('/agents/main/daily/2026-12-19.mbp.md', bytes)).rejects.toThrow(
		'another installation'
	)
	expect(await readFile(record, 'utf8')).toBe(other)
	expect(existsSync(join(history('mbp'), 'session.jsonl'))).toBe(false)
})

it('keeps a UUID installation and republishes a local name edit on restart', async () => {
	const id = randomUUID()
	const old = { id, kind: 'mac', name: 'Old Mac' }
	const path = join(base, 'shell.json')
	const record = join(history(id), 'shell.json')
	await mkdir(base)
	await mkdir(history(id), { recursive: true })
	await writeFile(path, JSON.stringify(old))
	await writeFile(record, JSON.stringify(old))
	await writeFile(join(base, 'settings.json'), JSON.stringify({ root: dir }))
	expect(await cli('context')).toMatchObject({ shellId: id, historyDir: history(id) })
	vi.stubEnv('SHELL', '/bin/sh')
	vi.stubEnv('PATH', process.env.PATH)
	vi.spyOn(daemon, 'serve').mockImplementation(async (ghost) => ghost.close())
	const target = conversation({}, { GHOST_HOME: home }, base)
	await main(target)
	expect(await readFile(path, 'utf8')).toBe(JSON.stringify(old))
	expect(JSON.parse(await readFile(record, 'utf8'))).toMatchObject({ ...old, uuid: id })
	await writeFile(path, JSON.stringify({ ...old, name: 'Work Mac' }))
	await main(target)
	expect(JSON.parse(await readFile(record, 'utf8'))).toMatchObject({
		id,
		uuid: id,
		name: 'Work Mac'
	})
	const conflict = JSON.stringify({ ...old, uuid: randomUUID() })
	await writeFile(record, conflict)
	await expect(main(target)).rejects.toThrow('another installation')
	expect(await readFile(record, 'utf8')).toBe(conflict)
	expect(daemon.serve).toHaveBeenCalledTimes(2)
})

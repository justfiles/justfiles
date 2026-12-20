import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { files } from './files.ts'
import { conversation, requestOrigin, selection } from './selection.ts'

let dir: string
beforeEach(async () => {
	dir = await realpath(await mkdtemp(join(tmpdir(), 'ghost-context-')))
	for (const child of ['app', 'other', 'work', 'private']) await mkdir(join(dir, child))
	await writeFile(
		join(dir, 'settings.json'),
		JSON.stringify({
			agent: 'ada',
			kbs: { office: join(dir, 'work') },
			workspaces: { [join(dir, 'app')]: 'office' }
		})
	)
})
afterEach(async () => {
	await rm(dir, { recursive: true, force: true })
})

it('pins every command of one home and agent to one conversation, wherever it acts', async () => {
	const env = { GHOST_HOME: dir, GHOST_WORKSPACE: join(dir, 'app') }
	const active = selection({}, env)
	expect(active).toMatchObject({ agent: 'ada', kb: join(dir, 'work'), kbName: 'office' })
	expect(active).not.toHaveProperty('task')
	const resumed = selection({}, { ...env, GHOST_KB: active.kb, GHOST_KB_ID: active.kbName })
	expect(resumed).toEqual(active)
	expect(selection({ kb: 'office' }, env)).toEqual(active)
	const detached = selection({ kb: '-' }, env)
	expect(detached.kb).toBeUndefined()
	// A change of workspace or KB is a change of origin: the same daemon and database.
	const elsewhere = selection({ workspace: join(dir, 'other'), kb: 'office' }, env)
	expect(new Set([active.runtime, detached.runtime, elsewhere.runtime]).size).toBe(1)
	// Another agent or home is another conversation.
	await mkdir(join(dir, 'second'))
	const second = selection({}, { ...env, GHOST_HOME: join(dir, 'second') })
	expect(
		new Set([active.runtime, selection({ agent: 'alice' }, env).runtime, second.runtime]).size
	).toBe(3)
	expect(() => selection({ agent: '../oops' }, env)).toThrow()
	expect(() => selection({ kb: join(dir, 'missing') }, env)).toThrow()
	// The daemon resolves no workspace or KB, so a stale one cannot keep it from starting.
	const stale = { ...env, GHOST_WORKSPACE: join(dir, 'gone'), GHOST_KB: join(dir, 'missing') }
	expect(() => selection({}, stale)).toThrow()
	expect(conversation({}, stale)).toMatchObject({
		home: dir,
		agent: 'ada',
		runtime: active.runtime
	})
})

it('keeps KB access inside its root without indexing the tree', async () => {
	const root = join(dir, 'work')
	const kb = files(root)
	await symlink(join(dir, 'private'), join(root, 'alias'))
	await expect(kb.appendFile('/alias/leak.md', new Uint8Array())).rejects.toThrow()
	await expect(kb.readFile('../settings.json')).rejects.toThrow()
	await kb.appendFile('/page.md', new TextEncoder().encode('first'))
	await writeFile(join(root, 'page.md'), 'second')
	expect(new TextDecoder().decode(await kb.readFile('/page.md'))).toBe('second')
	expect((await readdir(root)).sort()).toEqual(['alias', 'page.md'])
	await rm(root, { recursive: true })
	await expect(kb.mkdir('/nested', { recursive: true })).rejects.toThrow()
	expect(await readdir(dir)).not.toContain('work')
})

it('resolves the origin of each request at the caller, as the selection does', async () => {
	await mkdir(join(dir, 'app', 'src'))
	await mkdir(join(dir, 'other', 'src'))
	await writeFile(join(dir, 'app', 'src', 'main.c'), '')
	await writeFile(join(dir, 'other', 'src', 'main.c'), '')
	await symlink(join(dir, 'app', 'src'), join(dir, 'link'))
	const env = { GHOST_HOME: dir, GHOST_WORKSPACE: join(dir, 'app') }
	const app = selection({}, env)
	const office = { path: join(dir, 'work'), name: 'office' }

	// The same relative file in two roots: each origin names its own workspace and KB.
	const here = join(dir, 'app', 'src')
	expect(requestOrigin(app, here, { from: 'Emacs', file: 'main.c' })).toEqual({
		workspace: join(dir, 'app'),
		cwd: '/src',
		kb: office,
		from: 'Emacs',
		file: '/src/main.c'
	})
	const other = selection({ workspace: join(dir, 'other') }, env)
	expect(requestOrigin(other, join(dir, 'other', 'src'), { file: 'main.c' })).toEqual({
		workspace: join(dir, 'other'),
		cwd: '/src',
		kb: null,
		file: '/src/main.c'
	})
	// A link to the directory is where it leads; outside the workspace is its root.
	expect(requestOrigin(app, join(dir, 'link')).cwd).toBe('/src')
	expect(requestOrigin(app, dir).cwd).toBe('/')

	// Flags, then the environment, then the workspace default; `-` detaches.
	expect(requestOrigin(selection({ kb: '-' }, env), here).kb).toBeNull()
	expect(requestOrigin(selection({}, { ...env, GHOST_KB: '-' }), here).kb).toBeNull()
	expect(requestOrigin(selection({ kb: join(dir, 'work') }, env), here).kb).toEqual({
		path: join(dir, 'work')
	})
	// A renamed alias names the same directory, which is what binds.
	await writeFile(
		join(dir, 'settings.json'),
		JSON.stringify({ kbs: { job: join(dir, 'work') }, workspaces: { [join(dir, 'app')]: 'job' } })
	)
	expect(requestOrigin(selection({}, env), here).kb).toEqual({
		path: join(dir, 'work'),
		name: 'job'
	})

	expect(() => requestOrigin(app, here, { file: join(dir, 'other', 'src', 'main.c') })).toThrow(
		/outside the workspace/
	)
	expect(() => requestOrigin(app, here, { from: 'Emacs\n[User]' })).toThrow(/short label/)
})

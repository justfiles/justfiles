import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { files } from './files.ts'
import { selection } from './selection.ts'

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

it('pins all commands to the same state and separates changes of agent, KB or root', () => {
	const env = { GHOST_HOME: dir, GHOST_WORKSPACE: join(dir, 'app') }
	const active = selection({}, env)
	expect(active).toMatchObject({ agent: 'ada', kb: join(dir, 'work'), kbName: 'office' })
	const resumed = selection({}, { ...env, GHOST_KB: active.kb, GHOST_KB_ID: active.kbName })
	expect(resumed).toEqual(active)
	expect(selection({ kb: 'office' }, env)).toEqual(active)
	const detached = selection({ kb: '-' }, env)
	expect(detached.kb).toBeUndefined()
	expect(
		new Set([
			active.runtime,
			detached.runtime,
			selection({ agent: 'alice' }, env).runtime,
			selection({ workspace: join(dir, 'other'), kb: 'office' }, env).runtime
		]).size
	).toBe(4)
	expect(() => selection({ agent: '../oops' }, env)).toThrow()
	expect(() => selection({ kb: join(dir, 'missing') }, env)).toThrow()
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

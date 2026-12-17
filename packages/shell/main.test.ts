import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as fs from '@justfiles/fs/fs'
import { expect, it, vi } from 'vitest'
import * as daemon from './daemon.ts'
import { lock } from './lock.ts'
import { main } from './main.ts'
import { selection } from './selection.ts'

it('holds ownership through the last workspace scan, even if closing fails', async () => {
	const dir = await realpath(await mkdtemp(join(tmpdir(), 'shell-')))
	const root = join(dir, 'work')
	await mkdir(root)
	await writeFile(join(dir, 'settings.json'), JSON.stringify({ root: dir }))
	const selected = selection({}, { GHOST_HOME: join(dir, 'home'), GHOST_WORKSPACE: root }, dir)
	const path = join(selected.runtime, 'lock')
	const store = fs.fsStore(root)
	const close = store.close
	store.close = async () => {
		await close?.()
		expect(lock(path)).toBeUndefined()
		throw new Error('scan failed')
	}
	vi.spyOn(fs, 'fsStore').mockReturnValue(store)
	const serve = daemon.serve
	vi.spyOn(daemon, 'serve').mockImplementation((ghost, path) =>
		serve(ghost, path, { signal: AbortSignal.abort() })
	)
	vi.stubEnv('SHELL', '/bin/sh')
	vi.stubEnv('PATH', process.env.PATH)
	try {
		await expect(main(selected)).rejects.toThrow('scan failed')
		const release = lock(path)
		expect(release).toBeDefined()
		release?.()
	} finally {
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
		await rm(dir, { recursive: true, force: true })
	}
})

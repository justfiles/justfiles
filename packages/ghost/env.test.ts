import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { getOrThrow } from '@earendil-works/pi-durable/env'
import { registerEnvConformance } from '@earendil-works/pi-durable/testing'
import { volume } from '@justfiles/fs'
import { memStore } from '@justfiles/fs/mem'
import { describe, expect, it, vi } from 'vitest'
import { volumeEnv } from './env.ts'

/**
 * A recursive Volume watch reports structure, not content, so an edit to a file below a
 * recursive target goes unreported.
 */
const UNSUPPORTED_WATCHES = new Set([
	'watch follows directories created together with their contents',
	'watch keeps watching a path whose parent is renamed and recreated',
	'watch follows a directory replaced at the same path'
])

const REQUIRES_SHELL = new Set([
	'argv exec passes arguments to the program without shell parsing',
	'exec reports the stream of every chunk in both forms',
	'argv exec honors cwd and exit codes',
	'argv exec reports missing programs and empty argv as spawn errors',
	'windowed exec keeps the exact tail and counts what it skips',
	'argv exec distinguishes timeout from abort'
])

registerEnvConformance(
	{
		describe,
		expect,
		it: (name, test, timeoutMs) =>
			UNSUPPORTED_WATCHES.has(name) || REQUIRES_SHELL.has(name)
				? it.skip(name, test)
				: it(name, test, timeoutMs)
	},
	'volumeEnv',
	async (use) => {
		const vol = volume(memStore())
		await vol.mkdir('/work')
		const env = volumeEnv(vol)
		try {
			await use(env.at('/work'))
		} finally {
			await env.close()
		}
	},
	{ symlinks: false }
)

it('confines reads, writes, renames and listings through directory aliases', async () => {
	const vol = volume(memStore())
	await vol.mkdir('/private')
	await vol.writeFile('/private/key', new Uint8Array([1]))
	await vol.symlink('/private', '/alias')
	const workspace = volumeEnv(vol, ['/private'])
	const env = workspace.at('/')
	const ctx = BACKGROUND_CONTEXT
	for (const path of ['/private/key', '/alias/key']) {
		expect(await env.readBinaryFile(path, ctx)).toMatchObject({
			ok: false,
			error: { code: 'permission_denied' }
		})
		expect(await env.writeFile(path, 'x', ctx)).toMatchObject({ ok: false })
		expect(await env.renameFile(path, '/out', ctx)).toMatchObject({ ok: false })
	}
	expect(getOrThrow(await env.listDir('/', ctx)).map((e) => e.name)).not.toContain('private')
	expect(await vol.readFile('/private/key')).toEqual(new Uint8Array([1]))
	await workspace.close()
})

it('follows a file link only when allowed and never starts a shell or a tree scan', async () => {
	const vol = volume(memStore())
	await vol.writeFile('/a', new Uint8Array([1]))
	await vol.symlink('/a', '/b')
	const scan = vi.spyOn(vol, 'scan')
	const watch = vi.spyOn(vol, 'watch')
	const workspace = volumeEnv(vol)
	expect(watch).not.toHaveBeenCalled()
	const env = workspace.at('/')
	expect(watch).not.toHaveBeenCalled()
	expect((await env.openBinaryReader('/b', {}, BACKGROUND_CONTEXT)).ok).toBe(true)
	expect((await env.openBinaryReader('/b', { noFollow: true }, BACKGROUND_CONTEXT)).ok).toBe(false)
	expect(await env.exec('ls', undefined, BACKGROUND_CONTEXT)).toMatchObject({
		ok: false,
		error: { code: 'shell_unavailable' }
	})
	expect(scan).not.toHaveBeenCalled()
	expect(watch).toHaveBeenCalledTimes(1)
	await workspace.close()
})

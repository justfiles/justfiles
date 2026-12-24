import { sha256Hex } from '@justfiles/fs/store'
import { FileType } from '@justfiles/fs/types'
import type { WorkspaceVolume } from './types.ts'

export function workspace(vol: WorkspaceVolume, deny: readonly string[]) {
	let watching: Promise<(() => void) | undefined> | undefined
	function followExternalChanges() {
		watching ??= vol.watch('/', () => {}).catch(() => undefined)
	}

	async function authorized(path: string, follow = true, strict = false) {
		const at = await reached(vol, path, follow, strict)
		if (covers(deny, resolvePath('/', path)) || covers(deny, at))
			throw new Error(`EACCES: permission denied, ${path}`)
		return at
	}

	async function check(path: string, follow = true) {
		followExternalChanges()
		if (deny.length) await authorized(path, follow)
		return path
	}

	async function readSource(path: string, maxBytes: number) {
		followExternalChanges()
		const at = await authorized(path, true, true).catch((error) => {
			const missing = /^ENO(ENT|TDIR)/.test(error instanceof Error ? error.message : String(error))
			throw new Error(`${path} is ${missing ? 'not a file' : 'outside what may be read'}.`)
		})
		const found = await vol.lstat(at, { hashUpTo: maxBytes }).catch(() => undefined)
		if (found?.type !== FileType.Regular) throw new Error(`${at} is not a file.`)
		if (found.size > maxBytes) throw new Error(`${at} is larger than ${maxBytes} bytes.`)
		const bytes = await vol.readFile(at)
		// The Volume reads by path, so a link put in the way since the check would have been
		// followed. Hand over only the content the checked file held, an empty one may have no
		// hash, and only when the path still leads to that file.
		const held = found.contentHash ?? (found.size === 0n ? await sha256Hex(new Uint8Array()) : '')
		const still = await authorized(path, true, true).catch(() => undefined)
		const now = await vol.lstat(at).catch(() => undefined)
		if ((await sha256Hex(bytes)) !== held || still !== at || now?.ino !== found.ino)
			throw new Error(`${at} changed while it was read.`)
		return { at, bytes }
	}

	async function entries(path: string) {
		const dir = await authorized(path)
		return (await vol.readdir(path)).filter((e) => !covers(deny, join(dir, e.name)))
	}

	return {
		// Listing guides for the prompt alone must not start a workspace watch.
		skillFiles: {
			readdir: entries,
			readFile: async (path: string) => vol.readFile(await authorized(path, true, true))
		},
		readSource,
		async close() {
			const stop = await watching
			stop?.()
		},
		lstat: async (path: string) => vol.lstat(await check(path, false)),
		stat: async (path: string) => vol.stat(await check(path)),
		async realpath(path: string) {
			followExternalChanges()
			const at = await authorized(path)
			await vol.lstat(at)
			return at
		},
		readFile: async (path: string) => vol.readFile(await check(path)),
		writeFile: async (path: string, content: Uint8Array) =>
			vol.writeFile(await check(path), content),
		appendFile: async (path: string, content: Uint8Array) =>
			vol.appendFile(await check(path), content),
		mkdir: async (path: string, opts: { recursive: boolean }) => vol.mkdir(await check(path), opts),
		rm: async (path: string, opts: { recursive: boolean; force: boolean }) =>
			vol.rm(await check(path, false), opts),
		rename: async (src: string, dst: string) =>
			vol.rename(await check(src, false), await check(dst, false)),
		async readdir(path: string) {
			followExternalChanges()
			return (await entries(path)).map((e) => e.name)
		}
	}
}

/** Whether `deny`, however its paths are spelled, names `p` or a directory above it. */
function covers(deny: readonly string[], p: string): boolean {
	return deny.some((d) => {
		const dir = resolvePath('/', d)
		return dir === '/' || p === dir || p.startsWith(`${dir}/`)
	})
}

/**
 * The path a Volume call on `p` lands on, walked in the Volume's order: each symlink is
 * resolved before a `..` after it, the last one only with `follow`. Missing entries are kept
 * as named, and so is a dangling link's target, since a write through it creates that target.
 * A step above the root stays at the root, as in the Volume. With `strict` that is an error,
 * and so is a step through what is missing or no directory, as for a read in the Volume.
 */
async function reached(
	vol: Pick<WorkspaceVolume, 'lstat' | 'readlink'>,
	p: string,
	follow = true,
	strict = false
): Promise<string> {
	const queue = p.split('/').filter((name) => name !== '')
	let at = '/'
	let hops = 0
	while (queue.length > 0) {
		const name = queue.shift() as string
		if (name === '.') continue
		if (name === '..') {
			if (strict && at === '/') throw new Error(`EACCES: ${p} leaves the volume`)
			at = parentOf(at)
			continue
		}
		const next = join(at, name)
		const last = queue.length === 0
		const st =
			last && !follow
				? undefined
				: await vol.lstat(next).catch((error) => {
						if (strict && !last) throw error
						return undefined
					})
		if (st?.type !== FileType.Symlink) {
			if (strict && !last && st?.type !== FileType.Directory) throw new Error(`ENOTDIR: ${p}`)
			at = next
			continue
		}
		if (++hops > 40) throw new Error('ELOOP: too many levels of symbolic links')
		const target = await vol.readlink(next)
		if (target.startsWith('/')) at = '/'
		queue.unshift(...target.split('/').filter((part) => part !== ''))
	}
	return at
}

/** Join a directory path and an entry name (no normalisation needed — `name` is a leaf). */
export function join(dir: string, name: string): string {
	return dir === '/' ? `/${name}` : `${dir}/${name}`
}

export function parentOf(path: string): string {
	const i = path.lastIndexOf('/')
	return i <= 0 ? '/' : path.slice(0, i)
}

/** Resolve `path` against `base` and normalise (`.`/`..`, leading slash, no trailing). */
export function resolvePath(base: string, path: string): string {
	const parts: string[] = []
	for (const seg of `${path.startsWith('/') ? '' : `${base}/`}${path}`.split('/')) {
		if (seg === '' || seg === '.') continue
		if (seg === '..') {
			parts.pop()
			continue
		}
		parts.push(seg)
	}
	return `/${parts.join('/')}`
}

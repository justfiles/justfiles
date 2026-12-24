import { type BigIntStats, constants, watch } from 'node:fs'
import { lstat, mkdir, open, readdir, readlink, rename, rm, rmdir } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { ignored } from '@justfiles/fs/fs'
import { sha256Hex } from '@justfiles/fs/store'
import { FileType, type Stat } from '@justfiles/fs/types'
import type { WorkspaceVolume } from '@justfiles/ghost'

const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_WRONLY, O_APPEND, O_CREAT, O_EXCL, O_TRUNC } = constants

function denied(): never {
	throw new Error('EACCES: outside the workspace or private')
}

async function lookup(path: string) {
	try {
		return await lstat(path)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
	}
}

function info(s: BigIntStats): Stat {
	const type = s.isFile()
		? FileType.Regular
		: s.isDirectory()
			? FileType.Directory
			: s.isSymbolicLink()
				? FileType.Symlink
				: denied()
	return {
		ino: `${s.dev}:${s.ino}`,
		type,
		size: s.size,
		mode: Number(s.mode),
		mtimeNs: s.mtimeNs,
		ctimeNs: s.ctimeNs
	}
}

/** Open only a regular file. Never follow a replacement link or wait on a FIFO. */
async function read(path: string, expected?: Stat) {
	const file = await open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
	try {
		const s = await file.stat({ bigint: true })
		if (s.isDirectory()) throw new Error('EISDIR: cannot read a directory')
		if (!s.isFile()) denied()
		if (
			expected &&
			(info(s).ino !== expected.ino || s.size !== expected.size || s.ctimeNs !== expected.ctimeNs)
		)
			throw new Error('File changed before reading')
		const data = await file.readFile()
		return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
	} finally {
		await file.close()
	}
}

/** A live directory, with Volume paths. The shell supplies canonical host paths.
 * No catalogue or cache: a save by an editor or Bash is visible on the next lookup. */
export async function localVolume(root: string, privateRoot?: string): Promise<WorkspaceVolume> {
	// A host may fold case or Unicode spellings even though Volume names are exact.
	const key = (p: string) => p.normalize('NFD').toLowerCase()
	const secret = privateRoot && key(privateRoot)
	if (secret && (key(root) === secret || key(root).startsWith(secret + sep))) denied()

	const hidden = new Set(['.git', '.jfs'])
	const rules = join(root, '.justignore')
	if ((await lookup(rules))?.isFile()) {
		const { names, refused } = ignored(new TextDecoder().decode(await read(rules)))
		for (const name of names) hidden.add(key(name))
		for (const { line, reason } of refused) console.warn(`.justignore:${line}: ${reason}`)
	}

	const excluded = (parent: string, name: string) =>
		hidden.has(key(name)) || (secret && key(join(parent, name)) === secret)

	// Walk links ourselves. An absolute target starts at the Volume root, and '..'
	// acts on the resolved parent. A missing suffix is allowed for creation.
	async function local(path: string, follow = true): Promise<string> {
		if (!path.startsWith('/') || !(await lstat(root)).isDirectory()) denied()
		const parts = path.split('/').filter(Boolean)
		let at = root
		let hops = 0
		while (parts.length) {
			const name = parts.shift() as string
			if (name === '.') continue
			if (name === '..') {
				if (at === root) denied()
				at = dirname(at)
				continue
			}
			if (name.includes('\\') || excluded(at, name)) denied()
			const next = join(at, name)
			if (!follow && !parts.length) return next
			const s = await lookup(next)
			if (s?.isSymbolicLink()) {
				if (++hops > 40) throw new Error('ELOOP: too many symbolic links')
				const target = await readlink(next)
				if (target.startsWith('/')) at = root
				parts.unshift(...target.split('/').filter(Boolean))
			} else {
				if (s && parts.length && !s.isDirectory()) throw new Error('ENOTDIR: not a directory')
				if (s && !s.isDirectory() && !s.isFile()) denied()
				at = next
			}
		}
		return at
	}

	async function entry(path: string) {
		const at = await local(path, false)
		if (at === root || secret?.startsWith(key(at) + sep)) denied()
		return at
	}

	// A native recursive rm would also erase nested repositories and ignored files.
	// Leave excluded entries alone, so rmdir refuses their nonempty parents.
	async function remove(at: string, opts?: { recursive?: boolean; force?: boolean }) {
		if (!(await lookup(at))?.isDirectory()) return rm(at, { force: opts?.force ?? false })
		if (opts?.recursive) {
			for (const name of await readdir(at)) {
				if (!excluded(at, name)) await remove(join(at, name), opts)
			}
		}
		await rmdir(at)
	}

	async function write(path: string, data: Uint8Array, action: number) {
		const at = await local(path)
		const file = await open(at, O_WRONLY | O_CREAT | O_NOFOLLOW | O_NONBLOCK | action)
		try {
			await file.writeFile(data)
		} finally {
			await file.close()
		}
	}

	return {
		async stat(path) {
			return info(await lstat(await local(path), { bigint: true }))
		},
		async lstat(path, options) {
			const at = await local(path, false)
			const stat = info(await lstat(at, { bigint: true }))
			if (options && stat.type === FileType.Regular && stat.size <= options.hashUpTo)
				stat.contentHash = await sha256Hex(await read(at, stat))
			return stat
		},
		readlink: async (path) => readlink(await local(path, false)),
		readFile: async (path) => read(await local(path)),
		async writeFile(path, data, opts) {
			if (opts?.ifHash !== undefined || opts?.update)
				throw new Error('Unsupported conditional write')
			await write(path, data, opts?.exclusive ? O_EXCL : O_TRUNC)
		},
		appendFile: (path, data) => write(path, data, O_APPEND),
		async mkdir(path, opts) {
			await mkdir(await local(path), opts)
		},
		async readdir(path) {
			const at = await local(path)
			return (await readdir(at, { withFileTypes: true }))
				.filter(
					(d) => !excluded(at, d.name) && (d.isFile() || d.isDirectory() || d.isSymbolicLink())
				)
				.map((d) => ({
					name: d.name,
					ino: join(at, d.name),
					type: d.isDirectory()
						? FileType.Directory
						: d.isFile()
							? FileType.Regular
							: FileType.Symlink
				}))
		},
		async exists(path) {
			try {
				await lstat(await local(path))
				return true
			} catch {
				return false
			}
		},
		rm: async (path, opts) => remove(await entry(path), opts),
		rename: async (from, to) => rename(await entry(from), await entry(to)),
		async watch(path, listener, opts) {
			const at = await local(path)
			// Follow file replacement by watching the directory that binds the name.
			let dir = at
			while (dir !== root && !(await lookup(dir))?.isDirectory()) dir = dirname(dir)
			const watcher = watch(
				dir,
				{ persistent: false, recursive: opts?.recursive ?? false },
				(_, name) => {
					if (!name || dir === at || at === join(dir, name) || at.startsWith(join(dir, name) + sep))
						listener({})
				}
			)
			watcher.on('error', () => watcher.close())
			return () => watcher.close()
		}
	}
}

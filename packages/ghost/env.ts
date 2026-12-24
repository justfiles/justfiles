import type { Context } from '@earendil-works/chord/context'
import {
	type BinaryReader,
	type DirReader,
	type ExecutionEnv,
	ExecutionError,
	err,
	FileError,
	type FileErrorCode,
	type FileInfo,
	type FileWatcher,
	LineScanner,
	ok,
	type Result,
	type Shell,
	type TextLine
} from '@earendil-works/pi-durable/env'
import { FileType, type Stat } from '@justfiles/fs/types'
import type { WorkspaceVolume } from './types.ts'
import { join, parentOf, resolvePath, workspace } from './workspace.ts'

const bytes = (content: string | Uint8Array) =>
	typeof content === 'string' ? new TextEncoder().encode(content) : content

export function volumeEnv(volume: WorkspaceVolume, deny: readonly string[] = [], shell?: Shell) {
	const fs = workspace(volume, deny)
	const id = `volume:${crypto.randomUUID()}`

	const at = (cwd: string): ExecutionEnv => {
		const resolve = (path: string) => resolvePath(cwd, path)
		const lstatInfo = async (path: string) => toInfo(path, await fs.lstat(path))
		const makeParent = (path: string) => fs.mkdir(parentOf(path), { recursive: true })

		const env: ExecutionEnv = {
			id,
			cwd,
			absolutePath: async (path) => ok(resolve(path)),
			async joinPath(parts) {
				const joined = parts.join('/')
				const absolute = resolvePath('/', joined)
				return ok(joined.startsWith('/') ? absolute : absolute.slice(1) || '.')
			},
			readTextFile: (path, context) =>
				attempt(context, resolve(path), async (at) => decode(await fs.readFile(at))),
			openTextLineReader: (path, context) =>
				attempt(context, resolve(path), async (at) =>
					lineReader(at, decode(await fs.readFile(at)))
				),
			readTextLines: (path, options, context) =>
				attempt(context, resolve(path), async (at) =>
					splitLines(decode(await fs.readFile(at)))
						.slice(0, Math.max(0, options?.maxLines ?? Number.POSITIVE_INFINITY))
						.map((line) => line.text)
				),
			readBinaryFile: (path, context) => attempt(context, resolve(path), (at) => fs.readFile(at)),
			openBinaryReader: (path, options, context) =>
				attempt(context, resolve(path), async (at) => {
					if (options?.noFollow && (await fs.lstat(at)).type === FileType.Symlink)
						throw new FileError('invalid', 'Refusing to follow a symbolic link', at)
					const stat = await fs.stat(at)
					if (stat.type === FileType.Directory)
						throw new FileError('is_directory', 'Is a directory', at)
					if (stat.type !== FileType.Regular)
						throw new FileError('invalid', 'Not a regular file', at)
					// The bytes are read once, so the reader keeps the file it opened across a rename.
					return binaryReader(at, toInfo(at, stat), await fs.readFile(at))
				}),
			writeFile: (path, content, context) =>
				attempt(context, resolve(path), async (at) => {
					await makeParent(at)
					await fs.writeFile(at, bytes(content))
				}),
			appendFile: (path, content, context) =>
				attempt(context, resolve(path), async (at) => {
					await makeParent(at)
					await fs.appendFile(at, bytes(content))
				}),
			truncateFile: (path, size, context) =>
				attempt(context, resolve(path), async (at) => {
					if (!Number.isSafeInteger(size) || size < 0)
						throw new FileError('invalid', 'File size must be a non-negative safe integer', at)
					const bytes = new Uint8Array(size)
					bytes.set((await fs.readFile(at)).subarray(0, size))
					await fs.writeFile(at, bytes)
				}),
			// The Volume has no buffered handle to flush; the file only has to exist.
			flushFile: (path, context) =>
				attempt(context, resolve(path), async (at) => {
					if ((await fs.stat(at)).type === FileType.Directory)
						throw new FileError('is_directory', 'Is a directory', at)
				}),
			flushDir: (path, context) =>
				attempt(context, resolve(path), async (at) => {
					if ((await fs.stat(at)).type !== FileType.Directory)
						throw new FileError('not_directory', 'Not a directory', at)
				}),
			renameFile: (source, destination, context) =>
				attempt(context, resolve(source), (at) => fs.rename(at, resolve(destination))),
			fileInfo: (path, context) => attempt(context, resolve(path), lstatInfo),
			listDir: (path, context) =>
				attempt(context, resolve(path), async (at) => {
					const infos: FileInfo[] = []
					for (const name of await fs.readdir(at)) infos.push(await lstatInfo(join(at, name)))
					return infos
				}),
			openDirReader: (path, context) =>
				attempt(context, resolve(path), async (at) =>
					dirReader(at, await fs.readdir(at), lstatInfo)
				),
			watch: (targets, onChange, context) =>
				attempt(context, undefined, async () => {
					// A recursive Volume watch wakes on structure only, not on edits below it, and
					// names no path, so a change is reported as its target.
					let closed = false
					const stops = await Promise.all(
						targets.map((target) => {
							const at = resolve(target.path)
							return volume.watch(at, () => !closed && onChange({ kind: 'paths', paths: [at] }), {
								recursive: target.recursive
							})
						})
					)
					const watcher: FileWatcher = {
						mode: 'native',
						async stop() {
							if (closed) return
							closed = true
							for (const stop of stops) stop()
						}
					}
					return watcher
				}),
			canonicalPath: (path, context) => attempt(context, resolve(path), (at) => fs.realpath(at)),
			async exists(path, context) {
				const info = await env.fileInfo(path, context)
				if (info.ok) return ok(true)
				return info.error.code === 'not_found' ? ok(false) : err(info.error)
			},
			createDir: (path, options, context) =>
				attempt(context, resolve(path), (at) =>
					fs.mkdir(at, { recursive: options?.recursive ?? true })
				),
			remove: (path, options, context) =>
				attempt(context, resolve(path), (at) =>
					fs.rm(at, { recursive: options?.recursive ?? false, force: options?.force ?? false })
				),
			createTempDir: (prefix, context) =>
				attempt(context, undefined, async () => {
					const dir = `/tmp/${prefix ?? 'tmp-'}${crypto.randomUUID()}`
					await fs.mkdir(dir, { recursive: true })
					return dir
				}),
			async createTempFile(options, context) {
				const dir = await env.createTempDir('tmp-', context)
				if (!dir.ok) return dir
				const file = join(
					dir.value,
					`${options?.prefix ?? ''}${crypto.randomUUID()}${options?.suffix ?? ''}`
				)
				return attempt(context, file, async (at) => {
					await fs.writeFile(at, new Uint8Array())
					return at
				})
			},

			async exec(command, options, context) {
				if (!shell) return err(new ExecutionError('shell_unavailable', 'No shell available'))
				return shell.exec(command, { ...options, cwd: resolve(options?.cwd ?? '.') }, context)
			},
			async cleanup(context) {
				await shell?.cleanup(context)
			}
		}
		return env
	}
	return { at, read: fs.readSource, close: fs.close, skillFiles: fs.skillFiles }
}

/** Run `fn` on `path` as a pi `Result`: an abort before it starts, or its error as a `FileError`. */
async function attempt<T, P extends string | undefined>(
	context: Context,
	path: P,
	fn: (path: P) => Promise<T>
): Promise<Result<T, FileError>> {
	if (context.abortSignal?.aborted) return err(new FileError('aborted', 'aborted', path))
	try {
		return ok(await fn(path))
	} catch (error) {
		return err(toFileError(error, path))
	}
}

const CODES: Record<string, FileErrorCode> = {
	ENOENT: 'not_found',
	EACCES: 'permission_denied',
	EPERM: 'permission_denied',
	ENOTDIR: 'not_directory',
	EISDIR: 'is_directory',
	EINVAL: 'invalid',
	ELOOP: 'invalid',
	ENOSYS: 'not_supported'
}

function toFileError(error: unknown, path?: string): FileError {
	if (error instanceof FileError) return error
	const cause = error instanceof Error ? error : new Error(String(error))
	const code =
		CODES[(cause as Error & { code?: string }).code ?? cause.message.split(':', 1)[0] ?? ''] ??
		'unknown'
	return new FileError(code, cause.message, path, cause)
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

function toInfo(path: string, stat: Stat): FileInfo {
	const kind =
		stat.type === FileType.Symlink
			? 'symlink'
			: stat.type === FileType.Directory
				? 'directory'
				: 'file'
	return {
		name: path.slice(path.lastIndexOf('/') + 1),
		path,
		kind,
		size: Number(stat.size),
		mtimeMs: Number(stat.mtimeNs / 1_000_000n)
	}
}

/** UTF-8 text keeping a byte-order mark, as Node's `readFile(path, 'utf8')` does. */
function decode(bytes: Uint8Array): string {
	return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)
}

function splitLines(text: string): TextLine[] {
	if (text === '') return []
	const parts = text.split('\n')
	const last = parts.pop() as string
	const lines = parts.map((line) => ({ text: line, terminated: true }))
	if (last !== '') lines.push({ text: last, terminated: false })
	return lines
}

/** A reader that refuses use after close and stops on abort, as pi's readers do. */
function guarded(path: string) {
	let closed = false
	return {
		check(context: Context): FileError | undefined {
			if (context.abortSignal?.aborted) return new FileError('aborted', 'aborted', path)
			if (closed) return new FileError('invalid', 'Reader is closed', path)
		},
		async close() {
			closed = true
		}
	}
}

function lineReader(path: string, text: string) {
	const lines = splitLines(text)
	const state = guarded(path)
	return {
		async readLine(context: Context): Promise<Result<TextLine | undefined, FileError>> {
			const failed = state.check(context)
			return failed === undefined ? ok(lines.shift()) : err(failed)
		},
		close: state.close
	}
}

function binaryReader(path: string, info: FileInfo, bytes: Uint8Array): BinaryReader {
	const state = guarded(path)
	return {
		async info(context) {
			const failed = state.check(context)
			return failed === undefined ? ok(info) : err(failed)
		},
		async read(offset, length, context) {
			const failed = state.check(context)
			if (failed !== undefined) return err(failed)
			if (
				!Number.isSafeInteger(offset) ||
				!Number.isSafeInteger(length) ||
				offset < 0 ||
				length < 0
			)
				return err(
					new FileError('invalid', 'Offset and length must be non-negative integers', path)
				)
			return ok(bytes.slice(offset, offset + length))
		},
		async scanLines({ startLine, endLine }, context) {
			const failed = state.check(context)
			if (failed !== undefined) return err(failed)
			try {
				const scanner = new LineScanner(startLine, endLine)
				scanner.push(bytes)
				return ok(scanner.finish())
			} catch (error) {
				return err(new FileError('invalid', messageOf(error), path))
			}
		},
		close: state.close
	}
}

function dirReader(
	path: string,
	names: string[],
	info: (path: string) => Promise<FileInfo>
): DirReader {
	const state = guarded(path)
	return {
		async next(maxEntries, context) {
			const failed = state.check(context)
			if (failed !== undefined) return err(failed)
			if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0)
				return err(new FileError('invalid', 'maxEntries must be a positive integer', path))
			const entries: FileInfo[] = []
			while (entries.length < maxEntries && names.length > 0) {
				const at = join(path, names.shift() as string)
				try {
					entries.push(await info(at))
				} catch (error) {
					// An entry removed since the listing is skipped.
					const failure = toFileError(error, at)
					if (failure.code !== 'not_found') return err(failure)
				}
			}
			return ok({ entries, done: names.length === 0 })
		},
		close: state.close
	}
}

import type { FileType } from '@justfiles/fs/types'
import type { MemoryVolume as Volume } from './types.ts'

/** A directory's entry names, sorted so the prompt is the same on every backend; none if missing. */
export async function names(
	volume: Pick<Volume, 'readdir'>,
	dir: string,
	type?: FileType
): Promise<string[]> {
	try {
		return (await volume.readdir(dir))
			.filter((entry) => type === undefined || entry.type === type)
			.map((entry) => entry.name)
			.sort()
	} catch (error) {
		if (isMissing(error)) return []
		throw error
	}
}

/** A file's text; undefined when it does not exist or is a directory. */
export async function readText(
	volume: Pick<Volume, 'readFile'>,
	path: string
): Promise<string | undefined> {
	try {
		return new TextDecoder().decode(await volume.readFile(path))
	} catch (error) {
		if (isMissing(error) || (error instanceof Error && error.message.startsWith('EISDIR')))
			return undefined
		throw error
	}
}

function isMissing(error: unknown): boolean {
	return error instanceof Error && /^(ENOENT|ENOTDIR)/.test(error.message)
}

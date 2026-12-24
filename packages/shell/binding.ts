import { realpath, stat } from 'node:fs/promises'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import type { GhostDeps } from '@justfiles/ghost'
import { files } from './files.ts'
import { localVolume } from './local-volume.ts'
import { volumeCwd } from './paths.ts'
import { deviceShell } from './tools/bash.ts'

/**
 * The refusal of `roots` when one of them is the credential storage in `privateRoot` or inside
 * it, else undefined. Every tool of a request, Emacs and custom ones too, acts from its roots.
 */
export function refuseCredentials(
	privateRoot: string,
	...roots: (string | undefined)[]
): string | undefined {
	for (const root of roots)
		if (root && (root === privateRoot || root.startsWith(`${privateRoot}/`)))
			return 'Cannot use credential storage as a root'
}

/**
 * Opens a turn's workspace and KB on this device, from the paths its origin names, and on
 * macOS its Bash, freed again when the turn ends. Files are read as they are on disk, with no
 * index: a workspace can hold every checkout of a machine. Each turn has its own; nothing in the process changes. Credentials in `privateRoot` stay out of reach.
 */
export function deviceBinding(privateRoot: string): NonNullable<GhostDeps['bind']> {
	const device = process.platform === 'darwin'
	return {
		...(device ? { bash: 'device' as const } : {}),
		skillFiles(root) {
			if (refuseCredentials(privateRoot, root)) return undefined
			return files(root, privateRoot)
		},
		async open({ workspace: root, kb }) {
			// A moved or unmounted root fails the turn's calls; nothing stands in for it.
			const real = await realpath(root).catch(() => undefined)
			if (real !== root || !(await stat(root)).isDirectory())
				throw new Error(`The workspace ${root} is not there.`)
			const refusal = refuseCredentials(privateRoot, root, kb?.path)
			if (refusal !== undefined) throw new Error(refusal)
			const denied = volumeCwd(privateRoot, root)
			const bash = device ? deviceShell({ root, denied: privateRoot }) : undefined
			return {
				volume: await localVolume(root, privateRoot),
				deny: denied === '/' ? [] : [denied],
				bash,
				// An unmounted KB fails each KB call; it is never made again on the local disk.
				kb: kb ? files(kb.path, privateRoot) : undefined,
				async release() {
					await bash?.cleanup(context)
				}
			}
		}
	}
}

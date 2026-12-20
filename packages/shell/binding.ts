import { realpath, stat } from 'node:fs/promises'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { volume } from '@justfiles/fs'
import { fsStore } from '@justfiles/fs/fs'
import type { GhostDeps } from '@justfiles/ghost'
import { files } from './files.ts'
import { volumeCwd } from './paths.ts'
import { deviceShell } from './tools/bash.ts'

/**
 * Opens a turn's workspace and KB on this device, from the paths its origin names: the
 * workspace's index and, on macOS, its Bash, both freed again when the turn ends. Each turn has
 * its own; nothing in the process changes. Credentials in `privateRoot` stay out of reach.
 */
export function deviceBinding(privateRoot: string): NonNullable<GhostDeps['bind']> {
	const device = process.platform === 'darwin'
	return {
		...(device ? { bash: 'device' as const } : {}),
		async open({ workspace: root, kb }) {
			// A moved or unmounted root fails the turn's calls; nothing stands in for it.
			const real = await realpath(root).catch(() => undefined)
			if (real !== root || !(await stat(root)).isDirectory())
				throw new Error(`The workspace ${root} is not there.`)
			for (const path of [root, kb?.path])
				if (path && (path === privateRoot || path.startsWith(`${privateRoot}/`)))
					throw new Error('Cannot use credential storage as a root')
			const denied = volumeCwd(privateRoot, root)
			const store = fsStore(root, {
				mounts: denied === '/private' ? ['private'] : [],
				warn: (message) => console.warn(message)
			})
			const bash = device ? deviceShell({ root, denied: privateRoot }) : undefined
			return {
				volume: volume(store),
				deny: denied === '/' ? [] : [denied],
				bash,
				// An unmounted KB fails each KB call; it is never made again on the local disk.
				kb: kb ? files(kb.path, privateRoot) : undefined,
				async release() {
					try {
						await bash?.cleanup(context)
					} finally {
						// Unsubscribing stops new scans. An in-flight one can still publish the index.
						await store.close?.()
					}
				}
			}
		}
	}
}

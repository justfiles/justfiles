import type { Shell } from '@earendil-works/pi-durable/env'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { devicePath } from '../paths.ts'

const PROFILE = `(version 1)
(allow default)
(deny file-read* file-write* (subpath (param "DENIED")))`

export function deviceShell({
	root,
	denied
}: {
	root: string
	denied: string
}): Shell & { scope: 'device' } {
	const env = new NodeExecutionEnv({ cwd: root })
	return {
		scope: 'device',
		exec(command, options, context) {
			const argv = typeof command === 'string' ? ['bash', '-c', command] : command
			return env.exec(
				['/usr/bin/sandbox-exec', '-D', `DENIED=${denied}`, '-p', PROFILE, ...argv],
				{
					...options,
					cwd: devicePath(options?.cwd ?? '/', root),
					timeout: options?.timeout ?? 120,
					env: { ...options?.env, GHOST_VOLUME: root },
					spill: undefined
				},
				context
			)
		},
		cleanup: (context) => env.cleanup(context)
	}
}

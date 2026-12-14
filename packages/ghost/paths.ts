/** Paths on the home Volume. Single-Volume embedders retain the original layout. */
export function layout(home?: { agent: string; task?: string }) {
	const { agent = 'main', task } = home ?? {}
	for (const part of [agent, task]) {
		if (part !== undefined && !/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(part))
			throw new Error('Invalid agent or task id')
	}
	const root = home ? '' : '/.ghost'
	const dir = `${root}/agents/${agent}`
	const scope = task ? `/${task}` : ''
	const dailyDir = home ? `${dir}/daily${scope}` : '/.ghost/daily'
	const transcriptsDir = `${dir}/transcripts${scope}`
	const shellsDir = `${dir}/shells`
	const shellTranscripts = (shell: string) => `${transcriptsDir}/${shell}`
	return {
		agent,
		profile: home ? '/user/profile.md' : '/.ghost/user.md',
		userMemory: home ? '/user/core.md' : undefined,
		memory: home ? `${dir}/core.md` : '/.ghost/core.md',
		soul: `${dir}/soul.md`,
		skills: home ? [`${dir}/skills`, '/skills'] : ['/.ghost/skills'],
		dailyDir,
		daily: (day: string, shell: string) => `${dailyDir}/${day}.${shell}.md`,
		transcriptsDir,
		shellTranscripts,
		transcript: (shell: string, day: string) => `${shellTranscripts(shell)}/${day}.jsonl`,
		shellsDir,
		shellFile: (id: string) => `${shellsDir}/${id}.json`
	}
}

export type Layout = ReturnType<typeof layout>

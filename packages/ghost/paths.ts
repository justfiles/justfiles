const ID = /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u

/**
 * Paths on the home Volume. Single-Volume embedders retain the original layout. A home with a
 * task keeps that task's daily notes and transcripts apart; a home without one keeps one
 * journal per agent and shell under `shells/<shell>/`, and reads the task-scoped notes in place.
 */
export function layout(home?: { agent: string; task?: string }) {
	const { agent = 'main', task } = home ?? {}
	for (const part of [agent, task]) {
		if (part !== undefined && !ID.test(part)) throw new Error('Invalid agent or task id')
	}
	const root = home ? '' : '/.ghost'
	const dir = `${root}/agents/${agent}`
	const journal = home !== undefined && task === undefined
	const scope = task ? `/${task}` : ''
	const shellsDir = `${dir}/shells`
	const shellDir = (shell: string) => `${shellsDir}/${shell}`
	const dailyDir = journal ? shellsDir : home ? `${dir}/daily${scope}` : '/.ghost/daily'
	const transcriptsDir = `${dir}/transcripts${scope}`
	const shellTranscripts = (shell: string) => `${transcriptsDir}/${shell}`
	return {
		agent,
		/** Whether notes go to the agent's shell journal rather than a task's daily notes. */
		journal,
		/** The agent's directory; a promotion receipt names its source relative to it. */
		dir,
		profile: home ? '/user/profile.md' : '/.ghost/user.md',
		userMemory: home ? '/user/core.md' : undefined,
		memory: home ? `${dir}/core.md` : '/.ghost/core.md',
		soul: `${dir}/soul.md`,
		skills: home ? [`${dir}/skills`, '/skills'] : ['/.ghost/skills'],
		dailyDir,
		daily: (day: string, shell: string) =>
			journal ? `${shellDir(shell)}/${day}.md` : `${dailyDir}/${day}.${shell}.md`,
		/** Where this shell keeps receipts for notes promoted to a KB. */
		receipts: (shell: string) => (journal ? `${shellDir(shell)}/promoted` : `${dailyDir}/promoted`),
		/** The task-scoped daily notes a journal reads in place, one directory per task. */
		legacyDaily: journal ? `${dir}/daily` : undefined,
		transcriptsDir,
		shellTranscripts,
		transcript: (shell: string, day: string) => `${shellTranscripts(shell)}/${day}.jsonl`,
		shellsDir,
		/** This shell's directory, holding a transcript per session. */
		shellSessions: shellDir,
		shellFile: (id: string) => (journal ? `${shellDir(id)}/shell.json` : `${shellsDir}/${id}.json`)
	}
}

/** Whether `id` can name an agent, task or shell directory. */
export const isId = (id: string) => ID.test(id)

export type Layout = ReturnType<typeof layout>

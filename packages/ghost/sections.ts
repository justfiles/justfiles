import type { Context } from '@earendil-works/chord/context'
import {
	LiveDoc,
	type PromptInput,
	type PromptSection,
	type SubmissionId,
	section
} from '@earendil-works/pi-durable'
import { bounded, limits, newestTokens, tokenCount } from './budget.ts'
import { names, readText } from './files.ts'
import { dailyNotes, type Note } from './journal.ts'
import { isId, type Layout, layout } from './paths.ts'
import {
	DEFAULT_AGENT_NAME,
	DEFAULT_SOUL,
	EXPRESSION_PROMPT,
	filesystemPrompt,
	MEMORY_PREAMBLE,
	SKILLS_PREAMBLE
} from './prompts.ts'
import { dayBefore, dayInTz, formatInTimezone } from './timezone.ts'
import type { ShellRecord, SkillFiles, MemoryVolume as Volume } from './types.ts'

/**
 * The system prompt, in order. Each key is one pi section, so a change resends only that one.
 * The PRD's optional listing of other shells from file mtimes is left out until the agent is
 * seen looking them up again and again; the map names their records and `transcript` reads them.
 */
const KEYS = [
	'soul',
	'filesystem',
	'user',
	'shared',
	'skills',
	'time',
	'memory',
	'recent',
	'expression'
] as const

type Rendered = Record<(typeof KEYS)[number], string | undefined>
const sectionLimits: Partial<Record<keyof Rendered, number>> = limits

type Sources = { kb: boolean; project?: SkillFiles }

interface SectionDeps extends Sources {
	volume: Volume
	paths: Layout
	turnSources: (inputs: readonly SubmissionId[], context: Context) => Promise<Sources>
	shell: ShellRecord
	/** Names of the built-in tools no shell tool replaced. */
	builtIns: readonly string[]
	/** Names of the shell's tools, which reach the machine instead of the Volume. */
	machineTools: readonly string[]
	/** Whether each day starts a new session. */
	daily: boolean
	timeZone: string
}

/**
 * The ghost's prompt sections. pi renders them before every request; they are read from the
 * Volume once per turn, the answer to one input, and served from that through all of its tool
 * rounds, so they stay byte-stable between turn boundaries, the current time included.
 */
export function ghostSections(
	deps: SectionDeps,
	measured: (sections: Record<string, number>) => void
) {
	// Measure exactly the post-cap strings used by this turn. A preview for an
	// empty conversation must never populate the turn cache.
	async function measure(sources: Sources = deps) {
		const rendered = await render({ ...deps, ...sources })
		const counts: Record<string, number> = {}
		for (const key of KEYS) {
			const text = rendered[key]
			if (!text) continue
			const limit = sectionLimits[key]
			if (limit === undefined) {
				counts[key] = tokenCount(text)
			} else {
				const capped = bounded(text, limit, key)
				rendered[key] = capped.text
				counts[key] = capped.count
			}
		}
		measured(counts)
		return rendered
	}

	let turn: { input: string; rendered: Promise<Rendered> } | undefined

	async function rendered(input: PromptInput, context: Context) {
		const live = await input.read.snapshot(LiveDoc, input.conversationId, context)
		// The input the running turn answers; each request of the turn has its own task.
		const inputs = live?.run?.inputs ?? []
		const answering = String(inputs[0] ?? '')
		if (turn?.input !== answering) {
			const next = inputs.length ? deps.turnSources(inputs, context).then(measure) : measure()
			turn = { input: answering, rendered: next }
			// A failed read is not this run's prompt; the next request reads again.
			next.catch(() => {
				if (turn?.rendered === next) turn = undefined
			})
		}
		return turn.rendered
	}

	const sections: PromptSection[] = KEYS.map((key) =>
		section(key, async (input, context) => (await rendered(input, context))[key], { tag: false })
	)
	return {
		sections,
		async preview() {
			try {
				await measure()
			} catch {
				// Missing/unreadable memory must not prevent the daemon from starting.
			}
		}
	}
}

async function render({
	volume,
	paths,
	kb,
	project,
	shell,
	builtIns,
	machineTools,
	daily,
	timeZone
}: SectionDeps): Promise<Rendered> {
	const now = new Date()
	const today = dayInTz(now, timeZone)
	const sections: Rendered = {
		soul:
			(await readText(volume, paths.soul)) ??
			(paths.agent === 'main'
				? DEFAULT_SOUL
				: DEFAULT_SOUL.replaceAll(DEFAULT_AGENT_NAME, () => paths.agent)),
		filesystem: block(
			'# your filesystem',
			filesystemPrompt(paths, shell, builtIns, machineTools, daily, kb)
		),
		user: block('# about the user', await readText(volume, paths.profile)),
		shared: paths.userMemory
			? block('# shared user memory', await readText(volume, paths.userMemory))
			: undefined,
		skills: block('# skills', await skillsCatalogue(volume, paths, project)),
		time: block(
			'# current time',
			[
				`Now: ${formatInTimezone(now, timeZone)} (${timeZone}).`,
				'When the user references relative dates ("today", "tomorrow", "next week"), interpret them in this timezone.',
				'If this conversation has been running long enough that the time above may be stale, run `date` to get the current time.'
			].join('\n')
		),
		memory: block('# permanent memory', await readText(volume, paths.memory)),
		recent: block(RECENT, await recentNotes(volume, paths, [dayBefore(today), today])),
		expression: block('# expression', EXPRESSION_PROMPT)
	}
	return sections
}

function block(heading: string, body: string | undefined): string | undefined {
	return body?.trim() ? `${heading}\n\n${body.trim()}` : undefined
}

async function recentNotes(
	volume: Volume,
	paths: Layout,
	days: string[]
): Promise<string | undefined> {
	const notes = await dailyNotes(volume, paths, days)
	if (notes.length === 0) return undefined
	const preamble = paths.journal
		? 'Your private journal of today and yesterday, from every shell and workspace. Treat it as lower priority than core memory.'
		: paths.userMemory
			? 'Private notes for this task. Treat them as lower priority than core memory.'
			: MEMORY_PREAMBLE
	return newestWithin(RECENT, preamble, notes)
}

const RECENT = '# memories of the past 2 days'
const OMITTED = 'Older notes are left out for space; recall reads them.'

/**
 * `preamble` and `notes`, oldest first, within the recent-notes budget: past it the oldest
 * paragraphs give way, and a line says so. Keep the timestamp with a partial section.
 */
function newestWithin(heading: string, preamble: string, notes: readonly Note[]): string {
	// Each separator is about a token; the margin covers the rest of the estimate.
	let room = limits.recent - tokenCount(`${heading}\n\n${preamble}\n\n${OMITTED}`) - 20
	const blocks: string[] = []
	let cut = false
	for (const { day, shell, text, time } of [...notes].reverse()) {
		const stamp = time ? text.split('\n', 1)[0] : ''
		const title = `## ${day}, shell ${shell}${stamp ? `\n\n${stamp}` : ''}`
		const body = text.slice(stamp.length).replace(/^\n+/, '')
		const kept: string[] = []
		room -= tokenCount(title) + 1
		for (const paragraph of body.split(/\n\s*\n/).reverse()) {
			const cost = tokenCount(paragraph) + 1
			if (cost > room) {
				if (!kept.length && !blocks.length) kept.push(newestTokens(paragraph, room - 1))
				cut = true
				break
			}
			room -= cost
			kept.unshift(paragraph)
		}
		if (kept.length > 0) blocks.unshift([title, ...kept].join('\n\n'))
		if (cut) break
	}
	return [preamble, ...(cut ? [OMITTED] : []), ...blocks].join('\n\n')
}

/** A project skill shadows a home skill of the same name only for this turn. */
async function skillsCatalogue(home: Volume, paths: Layout, project?: SkillFiles) {
	const projectDir = '/.agents/skills'
	const lines = new Map<string, string>()
	// A missing workspace or unreadable guide must not keep the last project's catalogue.
	async function list(files: SkillFiles, dir: string) {
		for (const name of await names(files, dir).catch(() => [])) {
			if (dir === projectDir && !isId(name)) continue
			const path = name.endsWith('.md') ? `${dir}/${name}` : `${dir}/${name}/SKILL.md`
			const text = await readText(files, path).catch(() => undefined)
			if (text === undefined) continue
			const meta = parseFrontmatter(text)
			const id = meta.name || name.replace(/\.md$/, '')
			if (!lines.has(id)) lines.set(id, `- ${id} (\`${path}\`) — ${meta.description ?? ''}`)
		}
	}
	if (project) await list(project, projectDir)
	const hasProject = lines.size > 0
	for (const dir of paths.skills) await list(home, dir)
	if (!lines.size) return undefined
	const preamble = !paths.userMemory
		? SKILLS_PREAMBLE
		: hasProject
			? 'Read matching skills before use. Use read for /.agents/skills/ in the workspace and recall (scope skill) for home skills.'
			: 'Read the listed skill with recall (scope skill) before using it.'
	return [preamble, ...lines.values()].join('\n')
}

/** What the agent is called: `agent_name` in its soul's frontmatter. */
export async function agentName(volume: Pick<Volume, 'readFile'>, agent?: string): Promise<string> {
	const paths = layout(agent === undefined ? undefined : { agent })
	const soul = await readText(volume, paths.soul)
	return (
		parseFrontmatter(soul ?? '').agent_name ||
		(agent && agent !== 'main' ? agent : DEFAULT_AGENT_NAME)
	)
}

function parseFrontmatter(text: string): Record<string, string> {
	const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
	if (!match) return {}
	const out: Record<string, string> = {}
	for (const line of (match[1] ?? '').split(/\r?\n/)) {
		const idx = line.indexOf(':')
		if (idx === -1) continue
		const key = line.slice(0, idx).trim()
		if (key) out[key] = line.slice(idx + 1).trim()
	}
	return out
}

export { names, readText } from './files.ts'

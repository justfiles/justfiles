import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'

const command = join(import.meta.dirname, 'ghost-appearance.mjs')
const save = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value))
type Clip = [number, number][]
const holds = (clip: Clip) => clip.map(([, ms]) => ms)

// Synthetic sheets keep the tests independent of installed characters or artwork.
function actor(root: string, id: string, fast: boolean) {
	const dir = join(root, 'agents', id, 'character')
	mkdirSync(dir, { recursive: true })
	execFileSync('magick', ['-size', '80x64', fast ? 'xc:red' : 'xc:blue', join(dir, 'body.png')])
	const states: Record<string, Clip> = { 'talk.neutral': [[0, 150]] }
	for (const view of ['front', 'se', 'east', 'ne', 'back', 'nw', 'west', 'sw'])
		for (const action of ['stand', 'idle', 'walk', 'think', 'work'])
			states[`${action}-${view}`] = [
				[0, 500],
				[1, 500]
			]
	states['work-sw'] = [
		[1, fast ? 70 : 100],
		[0, 90]
	]
	states['work-east'] = [[1, fast ? 75 : 110]]
	if (fast) states['idle-front'] = [[1, 1500]]
	if (fast) {
		states['talk.angry'] = [[1, 450]]
		states['talk.curious'] = [[0, 420]]
		states['listen.curious'] = [
			[0, 3200],
			[1, 800]
		]
	}
	const body = {
		cell: [40, 64],
		pivot: [20, 62],
		portrait: [4, 1, 32, 32],
		count: 2,
		columns: 2,
		states
	}
	save(join(dir, 'body.json'), body)
	save(join(dir, 'config.json'), {
		scene: 'one',
		idle: fast ? { walkSpeed: 1.5, staySeconds: 2, preferences: { open: 6 } } : { staySeconds: 5 }
	})
	return { dir, body }
}

function room(root: string, id: string, alternate: boolean) {
	const dir = join(root, 'scenes', id)
	mkdirSync(dir, { recursive: true })
	execFileSync('magick', ['-size', '1280x1056', 'xc:none', join(dir, 'layers.png')])
	save(join(dir, 'scene.json'), {
		locations: {
			a: { x: 566, foot: 245, height: 100, facing: 'sw' },
			b: { x: 650, foot: 245, height: 100, facing: 'east', tags: ['open'], maxStaySeconds: 2.25 },
			c: { x: 603, foot: 252, height: 110 }
		},
		start: 'a',
		effects: { sparkles: alternate },
		paths: { a: ['b'], b: ['a'], c: ['a'] },
		actions: { work: alternate ? 'b' : 'a', think: alternate ? 'a' : 'b', talk: 'c' },
		activities: { thinking: 'think', working: 'work', writing: alternate ? 'think' : 'work' }
	})
	return dir
}

test.skipIf(spawnSync('magick', ['-version']).status !== 0)(
	'swap the actor and staging independently, including an undirected reply',
	() => {
		const root = mkdtempSync(join(tmpdir(), 'ghost-pair-'))
		try {
			const slow = actor(root, 'slow', false),
				fast = actor(root, 'fast', true)
			const first = room(root, 'one', false),
				second = room(root, 'two', true)
			const build = (character: string, stage: string) => {
				execFileSync(process.execPath, [command, character, stage, root], { stdio: 'pipe' })
				return JSON.parse(readFileSync(join(root, 'ghost-scene.json'), 'utf8'))
			}
			const keys = new Set()
			for (const avatar of [slow, fast])
				for (const stage of [first, second]) {
					const { key, states, next, stays, offsets, activities } = build(avatar.dir, stage)
					keys.add(key)
					expect(activities.writing).toBe(stage === first ? 'work' : 'think')
					expect(holds(states.work)).toEqual(
						holds(avatar.body.states[stage === first ? 'work-sw' : 'work-east'])
					)
					const xs = (clip: Clip) => new Set(clip.map(([tile]) => offsets[tile] + 64))
					expect(xs(states.work)).toEqual(new Set([stage === first ? 566 : 650]))
					expect(xs(states.think)).toEqual(new Set([stage === first ? 650 : 566]))
					expect(xs(states.done)).toEqual(new Set([603]))
					expect(next.done).toEqual(['listen'])
					if (stage === second) {
						expect(holds(states.done)).toEqual([50, 50, 50])
						expect(holds(states['repeat-done'])).toEqual([150])
						expect(xs(states['repeat-done'])).toEqual(xs(states.done))
					} else expect(states['repeat-done']).toBeUndefined()
					expect(xs(states.listen)).toEqual(xs(states.done))
					expect(holds(states.listen)).toEqual(
						avatar === fast ? [1500, 1500, 1500, 1500, 1500, 500] : Array(16).fill(500)
					)
					expect(next.listen).toEqual(['walk-c.a'])
					expect(holds(states.idle)).toEqual([500, 500])
					expect(holds(states['at-b'])).toEqual([500, 500])
					expect(stays).toEqual({
						idle: [1000, avatar === slow ? 9000 : 3000],
						'at-b': [1000, 2250]
					})
					expect(next['at-b']).toEqual(['walk-b.a'])
					expect(next.idle).toHaveLength(avatar === slow ? 1 : 6)
					if (avatar === fast) {
						expect(xs(states['talk.angry'])).toEqual(xs(states.done))
						expect(next['talk.angry']).toEqual(next.done)
						expect(next['talk.curious']).toEqual(['listen.curious'])
						expect(xs(states['listen.curious'])).toEqual(xs(states.done))
						expect(holds(states['listen.curious'])).toEqual([3200, 800, 3200, 800])
						expect(next['listen.curious']).toEqual(next.listen)
					}
				}
			expect(keys.size).toBe(4)
			delete fast.body.states['work-east']
			save(join(fast.dir, 'body.json'), fast.body)
			expect(() => build(fast.dir, first)).toThrow(/Missing clip work-east/)
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	},
	20000
)

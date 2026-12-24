import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'

const here = import.meta.dirname
const command = join(here, 'ghost-appearance.mjs')
const library = join(here, 'appearance')
const sensei = join(library, 'characters/sensei')
const study = join(library, 'scenes/study')
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const save = (path: string, data: unknown) => writeFileSync(path, JSON.stringify(data))
type Clip = [number, number][]
const holds = (clip: Clip) => clip.map(([, ms]) => ms)

test.skipIf(spawnSync('magick', ['-version']).status !== 0)(
	'swap the actor and staging independently, including an undirected reply',
	() => {
		const root = mkdtempSync(join(tmpdir(), 'ghost-pair-'))
		try {
			const other = join(root, 'other'),
				room = join(root, 'room')
			cpSync(sensei, other, { recursive: true })
			cpSync(study, room, { recursive: true })
			// A minimal second fixture with a different gesture, cadence and a
			// back-facing angry reply. It needs no directional talking clips.
			const body = read(join(other, 'body.json'))
			const clips = body.states
			clips['talk.neutral'] = clips['talk-front']
			clips['talk.angry'] = [[clips.back[0][0], 450]]
			for (const name of Object.keys(clips))
				if (name.startsWith('talk-') || name === 'talk') delete clips[name]
			clips['work-sw'] = [[clips.sw[0][0], 777]]
			clips['work-east'] = [[clips.east[0][0], 555]]
			save(join(other, 'body.json'), body)
			save(join(other, 'personality.json'), {
				walkSpeed: 1.5,
				staySeconds: 4,
				preferences: { open: 6 }
			})
			const config = read(join(room, 'scene.json'))
			config.actions.work = 'center'
			config.locations.center.facing = 'east'
			config.actions.think = 'window'
			config.effects = {}
			config.activities.writing = 'think'
			save(join(room, 'scene.json'), config)
			const build = (character: string, stage: string) => {
				execFileSync(process.execPath, [command, character, stage, root], { stdio: 'pipe' })
				return read(join(root, 'ghost-scene.json'))
			}
			const keys = new Set()
			for (const actor of [sensei, other])
				for (const stage of [study, room]) {
					const output = build(actor, stage)
					const { key, states, next, offsets } = output
					keys.add(key)
					expect(output.activities.writing).toBe(stage === study ? 'work' : 'think')
					const source = read(join(actor, 'body.json')).states
					const facing = stage === study ? 'sw' : 'east'
					expect(holds(states.work)).toEqual(holds(source[`work-${facing}`]))
					const xs = (clip: Clip) => new Set(clip.map(([tile]) => offsets[tile] + 64))
					expect(xs(states.work)).toEqual(new Set([stage === study ? 727 : 593]))
					expect(xs(states.think)).toEqual(new Set([stage === study ? 613 : 546]))
					expect(xs(states.done)).toEqual(new Set([630]))
					expect(states.idle.length).toBe(actor === sensei ? 18 : 6)
					if (actor === other) {
						expect(xs(states['talk.angry'])).toEqual(xs(states.done))
						expect(next['talk.angry']).toEqual(next.done)
						expect(next.idle.filter((id: string) => id === 'walk-window.center')).toHaveLength(6)
					} else if (stage === study) {
						expect(output).toEqual(read(join(here, 'ghost-scene.json')))
					}
				}
			expect(keys.size).toBe(4)
			delete clips['work-east']
			save(join(other, 'body.json'), body)
			expect(() => build(other, study)).toThrow(/Missing clip work-east/)
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	},
	20000
)

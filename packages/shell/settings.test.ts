import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { readSettings, volumeRoot } from './settings.ts'

describe('readSettings', () => {
	it('accepts a quick command thinking level and rejects unknown effort values', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'ghost-effort-'))
		try {
			const file = join(dir, 'settings.json')
			await writeFile(file, '{"effort":"medium"}')
			expect(readSettings(dir).effort).toBe('medium')
			await writeFile(file, '{"effort":"normal"}')
			expect(() => readSettings(dir)).toThrow(/settings.json: effort must be one of .*medium/)
		} finally {
			await rm(dir, { recursive: true })
		}
	})

	it('is empty without a settings.json, and the file when there is one', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'ghost-settings-'))
		try {
			expect(readSettings(dir)).toEqual({})
			await writeFile(join(dir, 'settings.json'), '{ "root": "/Volumes/files" }')
			expect(readSettings(dir)).toEqual({ root: '/Volumes/files' })
		} finally {
			await rm(dir, { recursive: true })
		}
	})
})

describe('volumeRoot', () => {
	it('is ~/files when the settings name none', () => {
		expect(volumeRoot({})).toBe(join(homedir(), 'files'))
	})

	it('expands ~ and keeps an absolute root', () => {
		expect(volumeRoot({ root: '~/other' })).toBe(join(homedir(), 'other'))
		expect(volumeRoot({ root: '/Volumes/files' })).toBe('/Volumes/files')
	})
})

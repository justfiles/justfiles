// Bake a character and a three-layer room into Ghost's two backgrounds
// and 128 × 96 patches. The renderer chooses idle destinations at runtime.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const directions = ['front', 'se', 'east', 'ne', 'back', 'nw', 'west', 'sw']
const W = 1280,
	H = 352,
	crop = 128,
	strip = 96,
	patch = 128
const { round, floor, max, min, PI } = Math
const rgb = (r, g, b) => (r | (g << 8) | (b << 16) | 0xff000000) >>> 0
function decode(bytes, w, h) {
	assert.equal(bytes.readUInt32BE(16), w)
	assert.equal(bytes.readUInt32BE(20), h)
	const buf = execFileSync('magick', ['png:-', '-depth', '8', 'rgba:-'], {
		input: bytes,
		maxBuffer: w * h * 4 + 1024
	})
	assert.equal(buf.length, w * h * 4)
	return new Uint32Array(buf.buffer, buf.byteOffset, w * h)
}
function encode(pixels) {
	return execFileSync(
		'magick',
		['-size', `${W}x${pixels.length / W}`, '-depth', '8', 'rgba:-', '-strip', 'png:-'],
		{ input: Buffer.from(pixels.buffer), maxBuffer: pixels.byteLength + 1024 }
	)
}
function blend(base, top) {
	const a = top >>> 24
	if (a === 255) return top
	if (!a) return base
	const mix = (shift) =>
		round((((base >>> shift) & 255) * (255 - a) + ((top >>> shift) & 255) * a) / 255)
	return rgb(mix(0), mix(8), mix(16))
}

function characterClips(body) {
	const { cell, pivot, portrait, count, columns, states } = body
	assert.deepEqual(cell, [40, 64])
	assert.deepEqual(pivot, [20, 62])
	assert.deepEqual(portrait, [4, 1, 32, 32])
	assert(
		Number.isInteger(columns) &&
			columns > 0 &&
			Number.isInteger(count) &&
			count > 0 &&
			count <= 4096 &&
			columns <= count
	)
	const clips = new Map()
	function add(key, frames) {
		assert(Array.isArray(frames) && frames.length > 0, `Missing clip ${key}`)
		for (const [tile, ms] of frames)
			assert(
				Number.isInteger(tile) &&
					tile >= 0 &&
					tile < count &&
					Number.isSafeInteger(ms) &&
					ms > 0 &&
					ms <= 60000,
				`Invalid frame in ${key}`
			)
		clips.set(key, frames)
	}
	for (const d of directions) {
		add(`stand-${d}`, states[`stand-${d}`] ?? states[d])
		for (const action of ['idle', 'walk', 'think', 'work'])
			add(`${action}-${d}`, states[`${action}-${d}`])
	}
	add('talk.neutral', states['talk.neutral'] ?? states['talk-front'] ?? states.talk)
	for (const [key, frames] of Object.entries(states))
		if (/^(?:talk|listen)\.[a-z][a-z0-9_-]*$/.test(key)) add(key, frames)
	return clips
}

// Cell offsets and projection are shared by all characters. A location
// supplies the screen-space foot pivot and projected 60-pixel height.
function painter(body, atlas, layers, effects) {
	const area = W * H,
		room = new Uint32Array(W * strip)
	const layer = (index, x, y) => layers[index * area + (y + crop) * W + x]
	function background(x, y, dim) {
		let c = blend(layer(0, x, y), layer(1, x, y))
		if (dim) c = blend(c, 0x38351726)
		return blend(c, layer(2, x, y))
	}
	function backdrop(dim) {
		for (let i = 0; i < room.length; i++) room[i] = background(i % W, floor(i / W), dim)
		return room.slice()
	}
	function draw({ x, foot, height, behind }, tile, mode, t) {
		const left = x - patch / 2
		const pixels = new Uint32Array(patch * strip)
		const speech = mode === 'talk',
			dim = speech && effects.dimSpeech
		const rise =
			speech && effects.sparkles
				? round(16 * max(0, 1 - t / 100) - 5 * Math.sin(min(1, max(0, (t - 80) / 190)) * PI))
				: 0
		const top = foot - height + rise - crop,
			width = round((height * 32) / 60)
		const u0 = (tile % body.columns) * 40 + 4,
			v0 = floor(tile / body.columns) * 64 + 2
		for (let j = 0; j < strip; j++)
			for (let i = 0; i < patch; i++) {
				const sx = left + i
				let c = layer(0, sx, j)
				if (!behind) c = blend(c, layer(1, sx, j))
				if (dim) c = blend(c, 0x38351726)
				const dx = i - patch / 2,
					dy = crop + j - foot - 1
				if ((dx / (height * 0.26)) ** 2 + (dy / (height * 0.044)) ** 2 <= 1)
					c = blend(c, 0x422b1329)
				const u = dx + round(width / 2),
					v = j - top
				if (u >= 0 && u < width && v >= 0 && v < height) {
					const col = u0 + floor(((u + 0.5) * 32) / width),
						row = v0 + floor(((v + 0.5) * 60) / height)
					c = blend(c, atlas[row * body.columns * 40 + col])
				}
				if (behind) c = blend(c, layer(1, sx, j))
				pixels[j * patch + i] = c
			}
		function dot(a, b, color) {
			const i = round(a) + patch / 2,
				j = round(b) + top
			if (i >= 0 && i < patch && j >= 0 && j < strip) pixels[j * patch + i] = color
		}
		if (mode === 'think' && effects.thoughtDots)
			for (let n = 0; n < 3; n++) {
				const y = -5 - 2 * Math.sin(t * 0.004 - n * 0.85)
				for (let a = -2; a <= 2; a++)
					for (let b = -2; b <= 2; b++)
						if (a * a + b * b <= 5)
							dot(18 + n * 7 + a, y + b, a * a + b * b <= 1 ? rgb(255, 244, 200) : rgb(41, 49, 66))
			}
		if (speech && effects.sparkles && t < 435)
			for (const sign of [-1, 1]) {
				const d = t / 435,
					a = sign * (36 + 18 * d),
					b = 30 - d * 10
				for (const [u, v, r, color] of [
					[a, b, 5, rgb(255, 246, 181)],
					[a + sign * 7, b + 17, 3, rgb(255, 207, 116)]
				]) {
					const size = round(r * Math.sin(d * PI))
					for (let i = -size; i <= size; i++) {
						dot(u + i, v, color)
						dot(u, v + i, color)
					}
				}
			}
		for (let n = 0; n < pixels.length; n++)
			pixels[n] = blend(pixels[n], layer(2, left + (n % patch), floor(n / patch)))
		return pixels
	}
	return { draw, backdrop }
}

const duration = (frames) => frames.reduce((total, [, ms]) => total + ms, 0)
function repeatFor(loop, remaining) {
	const frames = []
	for (let i = 0; remaining > 0; i++) {
		const [tile, ms] = loop[i % loop.length]
		frames.push([tile, min(ms, remaining)])
		remaining -= ms
	}
	return frames
}

function compose(body, clips, atlas, layers, scene, idle) {
	const { locations, actions, activities, start, paths, effects = {} } = scene
	for (const state of ['thinking', 'working', 'writing'])
		assert(['think', 'work'].includes(activities[state]), `Missing or invalid activity ${state}`)
	const { walkSpeed = 1, staySeconds = 4, preferences = {} } = idle
	assert(walkSpeed >= 0.25 && walkSpeed <= 4 && staySeconds >= 1 && staySeconds <= 300)
	const { draw, backdrop } = painter(body, atlas, layers, effects)
	const states = Object.create(null),
		next = Object.create(null),
		stays = Object.create(null),
		offsets = [],
		patches = [],
		seen = new Map()
	const name = (id) => (id === start ? 'idle' : `at-${id}`)
	const place = (id) => {
		assert(Object.hasOwn(locations, id), `Unknown location ${id}`)
		return locations[id]
	}
	for (const [id, { x, foot, height, facing, tags = [] }] of Object.entries(locations)) {
		assert(/^[a-z][a-z0-9_-]*$/.test(id) && Array.isArray(tags))
		assert(
			[x, foot, height].every(Number.isInteger) &&
				x >= 64 &&
				x <= W - 64 &&
				height > 0 &&
				height <= 230
		)
		assert(foot > crop && foot - height < crop + strip)
		if (id !== actions.talk || id === start)
			assert(directions.includes(facing), `Missing facing at ${id}`)
	}
	place(start)
	const weight = (id) =>
		max(1, ...(place(id).tags ?? []).map((tag) => min(10, round(preferences[tag] ?? 1))))
	function frame(p, tile, ms, mode, t) {
		assert(patches.length < 2048, 'Scene exceeds the patch budget')
		const pixels = draw(p, tile, mode, t)
		const key = `${p.x}:${createHash('sha256').update(pixels).digest('hex')}`
		if (!seen.has(key)) {
			seen.set(key, patches.length)
			offsets.push(p.x - patch / 2)
			patches.push(pixels)
		}
		return [seen.get(key), ms]
	}
	function action(id, clip, mode, t = 0) {
		const frames = []
		for (const [tile, ms] of clip) {
			let left = ms
			while (left > 0) {
				const step =
					mode === 'think' && effects.thoughtDots
						? 100
						: mode === 'talk' && effects.sparkles && t < 435
							? 50
							: left
				const dt = min(left, step)
				frames.push(frame(place(id), tile, dt, mode, t))
				t += dt
				left -= dt
			}
		}
		return frames
	}
	// Sample authored footfalls at their own frame boundaries and split
	// long holds for smooth travel. Preserve a whole number of strides.
	function walk(from, to) {
		const a = place(from),
			b = place(to)
		assert(from !== to)
		const dx = b.x - a.x,
			dy = b.foot - a.foot
		const dir = directions[(round((Math.atan2(dx, dy) * 4) / PI) + 8) % 8]
		const clip = clips.get(`walk-${dir}`)
		const cycles = max(1, round((Math.hypot(dx, dy) * 14) / duration(clip)))
		const span = cycles * duration(clip),
			key = `walk-${from}.${to}`
		const frames = []
		let t = 0
		for (let n = 0; n < cycles; n++)
			for (const [tile, ms] of clip) {
				for (let i = 0; i < ms; i += 80) {
					const dt = min(80, ms - i),
						f = t / span
					const lerp = (k) => round(a[k] + (b[k] - a[k]) * f)
					const p = {
						x: lerp('x'),
						height: lerp('height'),
						foot: lerp('foot'),
						behind: f < 0.5 ? a.behind : b.behind
					}
					frames.push(frame(p, tile, max(1, round(dt / walkSpeed))))
					t += dt
				}
			}
		states[key] = frames
		next[key] = [name(to)]
		return key
	}
	const choices = (id) => {
		const targets = paths[id] ?? []
		assert(Array.isArray(targets) && new Set(targets).size === targets.length)
		return targets.flatMap((to) => {
			assert(place(to).facing)
			return Array(weight(to)).fill(walk(id, to))
		})
	}
	for (const id of Object.keys(locations)) {
		const { facing, maxStaySeconds = 300 } = place(id)
		if (!facing) continue
		assert(Number.isFinite(maxStaySeconds) && maxStaySeconds >= 1 && maxStaySeconds <= 300)
		states[name(id)] = action(id, clips.get(`idle-${facing}`))
		const routes = choices(id)
		if (routes.length) {
			next[name(id)] = routes
			// Sample once per visit in Emacs. A 12s target gives 2–22s before room limits.
			const shortest = max(1, min(staySeconds, maxStaySeconds) / 6)
			const longest = min(maxStaySeconds, 2 * staySeconds - shortest)
			stays[name(id)] = [round(shortest * 1000), round(longest * 1000)]
		}
	}
	states.think = action(actions.think, clips.get(`think-${place(actions.think).facing}`), 'think')
	states.work = action(actions.work, clips.get(`work-${place(actions.work).facing}`), 'work')
	// Leave time for a reply at the dialogue spot before taking the first step.
	const exit = next[name(actions.talk)] ?? choices(actions.talk)
	function listen(key, clip) {
		states[key] = repeatFor(action(actions.talk, clip), 8000)
		next[key] = exit.length ? exit : ['idle']
	}
	listen('listen', clips.get('listen.neutral') ?? clips.get('idle-front'))
	for (const [clip, frames] of clips) {
		if (!clip.startsWith('talk.')) continue
		const key = clip === 'talk.neutral' ? 'done' : clip
		const hold = key === 'done' ? 'listen' : clip.replace(/^talk\./, 'listen.')
		if (hold !== 'listen' && clips.has(hold)) listen(hold, clips.get(hold))
		states[key] = action(actions.talk, frames, 'talk')
		// Directed speech may outlast the gesture. Repeat without the entrance.
		if (effects.sparkles) states[`repeat-${key}`] = action(actions.talk, frames, 'talk', 435)
		next[key] = [states[hold] ? hold : 'listen']
	}
	const image = new Uint32Array(W * strip * (2 + Math.ceil(patches.length / 10)))
	image.set(backdrop(false))
	image.set(backdrop(effects.dimSpeech), W * strip)
	patches.forEach((pixels, id) => {
		const base = (2 + floor(id / 10)) * strip * W + (id % 10) * patch
		for (let y = 0; y < strip; y++)
			image.set(pixels.subarray(y * patch, (y + 1) * patch), base + y * W)
	})
	return {
		image,
		metadata: {
			offsets,
			states,
			next,
			stays,
			activities,
			resume: { think: name(actions.think), work: name(actions.work) }
		}
	}
}

function build(character, scene, output, expected) {
	const files = [
		fileURLToPath(import.meta.url),
		join(character, 'body.json'),
		join(character, 'body.png'),
		join(character, 'config.json'),
		join(scene, 'scene.json'),
		join(scene, 'layers.png')
	]
	const inputs = files.map((f) => readFileSync(f))
	const key = createHash('sha256').update(Buffer.concat(inputs)).digest('hex')
	if (expected) assert.equal(key, expected, 'Inputs changed while compiling')
	const [, manifest, sprites, profile, config, room] = inputs
	const body = JSON.parse(manifest)
	const clips = characterClips(body)
	const atlas = decode(sprites, body.columns * 40, Math.ceil(body.count / body.columns) * 64)
	const { image, metadata } = compose(
		body,
		clips,
		atlas,
		decode(room, W, H * 3),
		JSON.parse(config),
		JSON.parse(profile).idle ?? {}
	)
	mkdirSync(output, { recursive: true })
	for (const [ext, bytes] of [
		['png', encode(image)],
		['json', `${JSON.stringify({ key, ...metadata })}\n`]
	]) {
		const path = join(output, `ghost-scene.${ext}`),
			tmp = `${path}.${process.pid}`
		writeFileSync(tmp, bytes)
		renameSync(tmp, path)
	}
	return metadata
}
build(...process.argv.slice(2))

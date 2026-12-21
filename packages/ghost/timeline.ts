/** One contribution, with its original heading and one-based position for recall. */
export interface Section {
	day: string
	shell: string
	source: string
	line: number
	text: string
	time?: string
	origin?: string
	instant?: number
}

const HEADING =
	/^### ((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d [+-](?:[01]\d|2[0-3]):[0-5]\d)(?:, (.+))?\s*$/
const OLD_HEADING = /^### \d\d:\d\d(?:, |$)/

/** Keep preambles and older headings untimed. Ignore example headings in fenced code. */
export function sections(day: string, shell: string, source: string, text: string): Section[] {
	const lines = text.split(/\r?\n/)
	const parts: Section[] = []
	let start = 0
	let fence = ''
	let stamp: Pick<Section, 'instant' | 'time' | 'origin'> = {}
	function flush(end: number) {
		const body = lines.slice(start, end).join('\n')
		if (body.trim()) parts.push({ day, shell, source, line: start + 1, text: body, ...stamp })
		start = end
	}

	for (const [i, line] of lines.entries()) {
		const marker = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1]
		if (fence) {
			if (marker?.startsWith(fence) && marker === line.trim()) fence = ''
			continue
		}
		if (marker) fence = marker
		const match = line.match(HEADING)
		if (match) {
			const [, time, origin] = match
			const instant = Date.parse(`${day}T${time.replace(' ', '')}`)
			if (!Number.isFinite(instant)) continue
			flush(i)
			stamp = { time, instant, origin }
		} else if (OLD_HEADING.test(line)) {
			flush(i)
			stamp = {}
		}
	}
	flush(lines.length)
	return parts
}

/** Untimed passages come first within a day, in stable source order. */
export function chronological(a: Section, b: Section) {
	if (a.day !== b.day) return a.day < b.day ? -1 : 1
	if (a.instant !== b.instant) return (a.instant ?? -Infinity) - (b.instant ?? -Infinity)
	return a.source === b.source ? a.line - b.line : a.source < b.source ? -1 : 1
}

// Compares every frame with the ones the site's own renderer makes, for all of its drawings.
//   node tests/frames.ts [--every N] [--show N] [whiteboard-comics] [name…]
//
// No two renderers agree on the edges of a line. What must not happen is ink in the wrong place, so what counts
// is how many pixels are far off, and by how much a frame is off as a whole. While a stroke is being drawn, resvg
// puts the tip of the pen up to 2 pixels from where it belongs, which is allowed for here.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { read } from './read.ts'

const [WIDTH, HEIGHT, FPS] = [1200, 630, 20]
const SIZE = WIDTH * HEIGHT * 4
/** A difference no antialiasing explains, out of 255. */
const FAR = 96
const MOST_FAR = 12 // pixels in the finished drawing
const MOST_FAR_AT_TIP = 120 // pixels in one frame of the animation
const MOST_MEAN = 8 // average difference of the pixels that have ink

type Result = { name: string, frames: number, max: number, far: number, tip: number, mean: number, at: string, error?: string }

if (isMainThread) {
	const { values, positionals } = parseArgs({ allowPositionals: true, options: { every: { type: 'string', default: '10' }, show: { type: 'string', default: '8' } } })
	const comics = resolve(positionals[0] ?? join(import.meta.dirname, '../../whiteboard-comics'))
	if (!existsSync(join(comics, 'drawings/ready'))) throw new Error(`${comics} is not whiteboard-comics`)
	const names = positionals.length > 1 ? positionals.slice(1) : readdirSync(join(comics, 'drawings/ready')).filter(name => name.endsWith('.svg')).map(name => name.slice(0, -4))
	const results: Result[] = []
	const queue = [...names]
	await Promise.all(Array.from({ length: Math.min(queue.length, availableParallelism()) }, () => new Promise<void>((done, fail) => {
		const worker = new Worker(new URL(import.meta.url), { workerData: { comics, every: Number(values.every) } })
		const next = () => {
			const name = queue.pop()
			if (name) worker.postMessage(name)
			else worker.terminate().then(() => done())
		}
		worker.on('message', (result: Result) => { results.push(result); next() })
		worker.on('error', fail)
		next()
	})))
	const bad = results.filter(({ error, far, tip, mean }) => error || far > MOST_FAR || tip > MOST_FAR_AT_TIP || mean > MOST_MEAN)
	results.sort((a, b) => b.far - a.far || b.tip - a.tip)
	for (const { name, max, far, tip, mean, at, error } of new Set([...results.slice(0, Number(values.show)), ...bad]))
		console.log(`${bad.some(b => b.name === name) ? 'BAD ' : 'ok  '} ${name}: ${error ?? `${far} pixels far off when finished, ${tip} on the way, worst ${max} at ${at}, mean ${mean.toFixed(2)}`}`)
	const sum = (pick: (result: Result) => number) => results.reduce((total, result) => total + pick(result), 0)
	console.log(`${results.length} drawings, ${sum(({ frames }) => frames)} frames compared, mean difference ${(sum(({ mean }) => mean) / results.length).toFixed(2)}, ${bad.length} bad`)
	process.exitCode = bad.length ? 1 : 0
} else {
	const { comics, every } = workerData as { comics: string, every: number }
	// It was in `server` until the site switched to Bloodink.
	const renderer = ['scripts', 'server'].map(folder => join(comics, folder, 'frame.ts')).find(existsSync)
	if (!renderer) throw new Error(`${comics} has no frame.ts`)
	const { framesOf } = await import(renderer) as { framesOf(svg: string): { duration: number, at(now?: number): Promise<{ pixels: Buffer }> } }
	parentPort!.on('message', async (name: string) => {
		const file = join(comics, 'drawings/ready', `${name}.svg`)
		const result: Result = { name, frames: 0, max: 0, far: 0, tip: 0, mean: 0, at: '' }
		try {
			const { duration, at } = framesOf(readFileSync(file, 'utf8'))
			const last = Math.ceil(duration / 1000 * FPS) + 1
			// The finished drawing, some of the animation, and the last frame.
			const wanted = Array.from({ length: last + 1 }, (_, i) => i).filter(i => i % every === 0 || i === last)
			let seen = 0
			for await (const frame of read(SIZE, join(import.meta.dirname, '../bloodink'), ['frames', file, String(every)])) {
				const index = wanted[seen++]
				if (index === undefined) continue
				const { pixels } = await at(index ? (index - 1) * 1000 / FPS : Infinity)
				compare(frame, pixels, index, result, index === 0 || index === last)
				if (process.env.DUMP === `${name}:${index}`) for (const [who, data] of [['ours', frame], ['theirs', pixels]] as const) writeFileSync(`${process.env.DUMP_TO ?? '.'}/${who}.rgba`, data)
			}
			if (seen !== wanted.length) result.error = `${seen} frames instead of ${wanted.length}`
		} catch (error) {
			result.error = String(error)
		}
		parentPort!.postMessage(result)
	})
}

function compare(ours: Buffer, theirs: Buffer, index: number, result: Result, finished: boolean) {
	let [max, far, sum, ink, where] = [0, 0, 0, 0, 0]
	const [a, b] = [new Uint32Array(ours.buffer, ours.byteOffset, SIZE / 4), new Uint32Array(theirs.buffer.slice(theirs.byteOffset, theirs.byteOffset + SIZE))]
	for (let i = 0; i < a.length; i++) {
		const [p, q] = [a[i]!, b[i]!]
		if (q !== 0xffffffff) ink++
		if (p === q) continue
		const difference = Math.max(Math.abs((p & 255) - (q & 255)), Math.abs((p >> 8 & 255) - (q >> 8 & 255)), Math.abs((p >> 16 & 255) - (q >> 16 & 255)))
		sum += difference
		if (difference > FAR) far++
		if (difference > max) [max, where] = [difference, i]
	}
	result.frames++
	// Judged on its own, a frame with a few dots of ink says little.
	if (ink > 500) result.mean = Math.max(result.mean, sum / ink)
	if (finished) result.far = Math.max(result.far, far)
	else result.tip = Math.max(result.tip, far)
	if (max > result.max) [result.max, result.at] = [max, `${where % WIDTH},${Math.floor(where / WIDTH)} of frame ${index}`]
}

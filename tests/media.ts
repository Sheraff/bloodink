// Decodes the GIF and the MP4 of every drawing with ffmpeg, and compares them with the frames they were made from.
// All are made in one go, as the site does, because that is when drawings share the processor.
//   node tests/media.ts [--every N] [whiteboard-comics] [name…]
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { read } from './read.ts'

const [WIDTH, HEIGHT, FPS, HOLD] = [1200, 630, 20, 60]
const PIXELS = WIDTH * HEIGHT
const PROGRAM = join(import.meta.dirname, '../bloodink')
const LEAST = { gif: 40, mp4: 36 } // dB
/** How far paper may be from white, in blocks without any ink. */
const MOST_STAIN = { gif: 0, mp4: 1 }
const MOST_BYTES = 600_000 // WhatsApp shows nothing above that

type Kind = 'gif' | 'mp4'
type Result = { name: string, problems: string[], bytes: Record<Kind, number>, worst: Record<Kind, number>, mean: Record<Kind, number> }

if (isMainThread) {
	const { values, positionals } = parseArgs({ allowPositionals: true, options: { every: { type: 'string', default: '10' } } })
	const drawings = join(resolve(positionals[0] ?? join(import.meta.dirname, '../../whiteboard-comics')), 'drawings/ready')
	const names = positionals.length > 1 ? positionals.slice(1) : readdirSync(drawings).filter(name => name.endsWith('.svg')).map(name => name.slice(0, -4))
	const work = mkdtempSync(join(tmpdir(), 'bloodink-'))
	const [from, to] = [join(work, 'from'), join(work, 'to')]
	const results: Result[] = []
	try {
		mkdirSync(from)
		mkdirSync(to)
		for (const name of names) symlinkSync(join(drawings, `${name}.svg`), join(from, `${name}.svg`))
		execFileSync(PROGRAM, [from, to], { stdio: ['ignore', 'ignore', 'inherit'] })
		const queue = [...names]
		await Promise.all(Array.from({ length: Math.min(queue.length, availableParallelism()) }, () => new Promise<void>((done, fail) => {
			const worker = new Worker(new URL(import.meta.url), { workerData: { drawings, to, every: Number(values.every) } })
			const next = () => {
				const name = queue.pop()
				if (name) worker.postMessage(name)
				else worker.terminate().then(() => done())
			}
			worker.on('message', (result: Result) => { results.push(result); next() })
			worker.on('error', fail)
			next()
		})))
	} finally {
		rmSync(work, { recursive: true })
	}
	for (const { name, problems } of results) for (const problem of problems.slice(0, 2)) console.log(`BAD  ${name}: ${problem}`)
	for (const kind of ['gif', 'mp4'] as const) {
		const total = (pick: (result: Result) => number) => results.reduce((sum, result) => sum + pick(result), 0)
		console.log(`${kind}: ${(total(({ bytes }) => bytes[kind]) / results.length / 1000).toFixed(1)} KB on average, ${(Math.max(...results.map(({ bytes }) => bytes[kind])) / 1000).toFixed(1)} KB at most, ${(total(({ mean }) => mean[kind]) / results.length).toFixed(1)} dB on average, ${Math.min(...results.map(({ worst }) => worst[kind])).toFixed(1)} dB for the worst frame`)
	}
	const bad = results.filter(({ problems }) => problems.length).length
	console.log(`${results.length} drawings, ${bad} bad`)
	process.exitCode = bad ? 1 : 0
} else {
	const { drawings, to, every } = workerData as { drawings: string, to: string, every: number }
	parentPort!.on('message', async (name: string) => {
		const result: Result = { name, problems: [], bytes: { gif: 0, mp4: 0 }, worst: { gif: 99, mp4: 99 }, mean: { gif: 0, mp4: 0 } }
		try {
			for (const kind of ['gif', 'mp4'] as const) await check(kind, name, join(to, `${name}.${kind}`), result)
		} catch (error) {
			result.problems.push(String(error))
		}
		parentPort!.postMessage(result)
	})

	async function check(kind: Kind, name: string, file: string, result: Result) {
		const size = result.bytes[kind] = statSync(file).size
		if (size > MOST_BYTES) result.problems.push(`the ${kind} has ${size} bytes`)
		const filter = `${kind === 'gif' ? `fps=${FPS},` : ''}select='not(mod(n\\,${every}))'`
		const format = kind === 'gif' ? 'rgba' : 'yuv420p' // nothing between the video and this test
		const decoded = read(kind === 'gif' ? PIXELS * 4 : PIXELS * 1.5, 'ffmpeg', ['-v', 'warning', '-threads', '1', '-i', file, '-vf', filter, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', format, '-'])
		const source = read(PIXELS * 4, PROGRAM, ['frames', join(drawings, `${name}.svg`), String(every)])
		const last = Buffer.alloc(PIXELS * 4)
		const video = Buffer.alloc(PIXELS * 1.5)
		let [count, sum, seen] = [0, 0, 0]
		for await (const shown of decoded) {
			seen++
			const next = await source.next()
			// While the finished drawing is held, only the decoder has frames.
			if (!next.done) {
				next.value.copy(last)
				if (kind === 'mp4') convert(last, video)
			} else if (seen * every < HOLD) continue
			const [quality, stain] = kind === 'gif' ? compare(shown, last, last, 4) : compare(shown, video, last, 1)
			// The last source frame can be between two of the decoder's.
			if (quality < LEAST[kind] && !next.done && result.worst[kind] >= LEAST[kind] && seen > 1 && await isLast(source)) continue
			sum += quality
			count++
			result.worst[kind] = Math.min(result.worst[kind], quality)
			if (stain > MOST_STAIN[kind]) result.problems.push(`${kind} frame ${(seen - 1) * every}: a stain of ${stain}`)
		}
		result.mean[kind] = sum / count
		if (result.worst[kind] < LEAST[kind]) result.problems.push(`${kind}: a frame has only ${result.worst[kind].toFixed(1)} dB`)
		if (!(await source.next()).done) result.problems.push(`${kind}: frames are missing`)
	}

	const isLast = async (source: AsyncGenerator<Buffer>) => (await source.next()).done
}

/** BT.709 as the standard has it, with chroma shared by four pixels. */
function convert(rgba: Buffer, video: Buffer) {
	for (let i = 0; i < PIXELS; i++) video[i] = Math.round(16 + 219 / 255 * (.2126 * rgba[i * 4]! + .7152 * rgba[i * 4 + 1]! + .0722 * rgba[i * 4 + 2]!))
	for (let y = 0; y < HEIGHT; y += 2) for (let x = 0; x < WIDTH; x += 2) {
		let [r, g, b] = [0, 0, 0]
		for (const i of [y * WIDTH + x, y * WIDTH + x + 1, (y + 1) * WIDTH + x, (y + 1) * WIDTH + x + 1]) {
			r += rgba[i * 4]! / 4
			g += rgba[i * 4 + 1]! / 4
			b += rgba[i * 4 + 2]! / 4
		}
		const luma = .2126 * r + .7152 * g + .0722 * b
		const at = PIXELS + y / 2 * WIDTH / 2 + x / 2
		video[at] = Math.round(128 + 224 / 255 * (b - luma) / 1.8556)
		video[at + PIXELS / 4] = Math.round(128 + 224 / 255 * (r - luma) / 1.5748)
	}
}

/** Peak signal-to-noise ratio, and the largest error in blocks of 16 by 16 pixels without any ink. */
function compare(shown: Buffer, wanted: Buffer, source: Buffer, step: number): [quality: number, stain: number] {
	const pixels = new Uint32Array(source.buffer, source.byteOffset, PIXELS)
	const blocks = new Uint8Array(Math.ceil(WIDTH / 16) * Math.ceil(HEIGHT / 16))
	for (let i = 0; i < PIXELS; i++) if (pixels[i] !== 0xffffffff) blocks[(i / WIDTH >> 4) * 75 + (i % WIDTH >> 4)] = 1
	let [error, stain] = [0, 0]
	for (let i = 0; i < wanted.length; i++) {
		const off = Math.abs(shown[i]! - wanted[i]!)
		if (!off) continue
		error += off * off
		if (off <= stain) continue
		let [x, y] = [i / step % WIDTH, i / step / WIDTH]
		if (step === 1 && i >= PIXELS) {
			const at = (i - PIXELS) % (PIXELS / 4)
			;[x, y] = [at % (WIDTH / 2) * 2, Math.floor(at / (WIDTH / 2)) * 2]
		}
		if (!blocks[(y >> 4) * 75 + (x >> 4)]) stain = off
	}
	const samples = step === 4 ? PIXELS * 3 : wanted.length
	return [error ? Math.min(99, 10 * Math.log10(255 * 255 * samples / error)) : 99, stain]
}

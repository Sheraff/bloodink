import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, openSync, readSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { threadId } from 'node:worker_threads'

let files = 0

/**
 * What a command writes, in pieces of `size` bytes. Each piece is only good until the next one.
 * It goes through a file, as reading gigabytes from a child process keeps Node busier than comparing them.
 */
export async function* read(size: number, command: string, args: string[]) {
	const path = join(tmpdir(), `bloodink-${process.pid}-${threadId}-${files++}`)
	const file = openSync(path, 'wx+')
	unlinkSync(path)
	try {
		const child = spawn(command, args, { stdio: ['ignore', file, 'pipe'] })
		let said = ''
		child.stderr!.on('data', data => { said += data })
		const [code] = await once(child, 'close')
		if (code !== 0 || said) throw new Error(`${command} stopped with ${code}: ${said.slice(0, 200)}`)
		const piece = Buffer.alloc(size)
		for (let at = 0, length = size; ; at += size) {
			length = readSync(file, piece, 0, size, at)
			if (!length) return
			if (length < size) throw new Error(`${command} stopped in the middle of a frame`)
			yield piece
		}
	} finally {
		closeSync(file)
	}
}

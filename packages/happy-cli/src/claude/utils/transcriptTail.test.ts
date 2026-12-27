import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { appendFile, mkdtemp, rename, rm, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { TranscriptTail } from './transcriptTail'

describe('TranscriptTail', () => {
  let dir: string
  let path: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'transcript-tail-'))
    path = join(dir, 'session.jsonl')
  })

  afterEach(() => rm(dir, { recursive: true, force: true }))

  async function read(tail: TranscriptTail): Promise<string[]> {
    const lines: string[] = []
    await tail.read((line) => lines.push(line))
    return lines
  }

  it('hands out only what was appended', async () => {
    await writeFile(path, 'one\ntwo\n')
    const tail = new TranscriptTail(path)
    expect(await read(tail)).toEqual(['one', 'two'])
    expect(await read(tail)).toEqual([])
    await appendFile(path, 'three\n')
    expect(await read(tail)).toEqual(['three'])
  })

  it('does not read an unchanged file again', async () => {
    await writeFile(path, 'one\nunfinished')
    const tail = new TranscriptTail(path)
    expect(await tail.read(() => { })).toBe(true)
    expect(await tail.read(() => { throw new Error('read again') })).toBe(false)
  })

  it('joins lines and characters split across chunks', async () => {
    const lines = ['a', 'é😀'.repeat(20), '', 'x'.repeat(100), 'end']
    await writeFile(path, lines.join('\n') + '\n')
    for (const chunk of [1, 3, 7, 64]) {
      expect(await read(new TranscriptTail(path, chunk))).toEqual(lines)
    }
  })

  it('hands out an unfinished last line, and again once it ends', async () => {
    await writeFile(path, 'one\ntw')
    const tail = new TranscriptTail(path)
    expect(await read(tail)).toEqual(['one', 'tw'])
    await appendFile(path, 'o\nthree\n')
    expect(await read(tail)).toEqual(['two', 'three'])
  })

  it('starts over when the file is cut short', async () => {
    await writeFile(path, 'one\ntwo\n')
    const tail = new TranscriptTail(path)
    await read(tail)
    await truncate(path, 4)
    expect(await read(tail)).toEqual(['one'])
  })

  it('starts over when the file is replaced', async () => {
    await writeFile(path, 'one\n')
    const tail = new TranscriptTail(path)
    await read(tail)
    await writeFile(join(dir, 'next'), 'one\ntwo\n')
    await rename(join(dir, 'next'), path)
    expect(await read(tail)).toEqual(['one', 'two'])
  })

  it('starts over when a line was removed in place and others appended', async () => {
    // Claude Code drops a message this way; the file can be longer again by the next read.
    await writeFile(path, 'one\ntwo\nthree\n')
    const tail = new TranscriptTail(path)
    await read(tail)
    await writeFile(path, 'one\nthree\nfour\nfive\n')
    expect(await read(tail)).toEqual(['one', 'three', 'four', 'five'])
  })

  it('goes on after a line whose callback threw', async () => {
    await writeFile(path, 'one\ntwo\nthree\n')
    const tail = new TranscriptTail(path)
    await expect(tail.read((line) => { if (line === 'two') throw new Error('no') })).rejects.toThrow('no')
    expect(await read(tail)).toEqual(['three'])
  })
})

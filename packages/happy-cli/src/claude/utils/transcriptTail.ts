import { open, type FileHandle } from "node:fs/promises";

const NEWLINE = 0x0a;

/** Bytes read at once. Parsing pauses between chunks, so a huge transcript never blocks the process for long. */
const DEFAULT_CHUNK_BYTES = 1024 * 1024;

/** Bytes kept from before the read position, to notice a file rewritten in place. */
const GUARD_BYTES = 256;

/**
 * Follows a JSONL file, handing out each line once as it is appended.
 *
 * A long session's transcript runs to 100 MB and more, and it is polled every
 * few seconds: reading it whole each time blocked the process for seconds, and
 * with it every message on its way to the app.
 *
 * A file that was replaced, cut short or rewritten is read again from the
 * start, so a caller must tolerate seeing a line twice. So is a last line
 * without its newline: it is handed out as it stands, and again once ended.
 */
export class TranscriptTail {
    /** Everything before this byte has been handed out. Always the start of a line. */
    private offset = 0;
    private inode: number | null = null;
    /** The bytes just before [offset]. */
    private guard: Buffer = Buffer.alloc(0);
    /** The size the last complete read ended at. */
    private readSize = 0;
    private readMtimeMs = 0;

    constructor(private readonly path: string, private readonly chunkBytes: number = DEFAULT_CHUNK_BYTES) { }

    /**
     * Hands every line not handed out yet to [onLine]. A line whose callback
     * throws counts as handed out; the next read goes on after it. Returns
     * whether there was anything to read; throws if the file can't be read.
     */
    async read(onLine: (line: string) => void): Promise<boolean> {
        const file = await open(this.path, 'r');
        try {
            const stat = await file.stat();
            if (stat.ino === this.inode && stat.size === this.readSize && stat.mtimeMs === this.readMtimeMs) {
                return false;
            }
            if (stat.ino !== this.inode || stat.size < this.offset || !(await this.guardHolds(file))) {
                this.offset = 0;
                this.guard = Buffer.alloc(0);
            }
            this.inode = stat.ino;

            // Bytes from [offset] on that hold no newline yet, in the order read.
            let partial: Buffer[] = [];
            let position = this.offset;
            while (true) {
                const buffer = Buffer.allocUnsafe(this.chunkBytes);
                const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
                if (bytesRead === 0) break;
                position += bytesRead;
                const chunk = buffer.subarray(0, bytesRead);
                let start = 0;
                for (let end = chunk.indexOf(NEWLINE); end >= 0; end = chunk.indexOf(NEWLINE, start)) {
                    const rest = chunk.subarray(start, end + 1);
                    const line = partial.length > 0 ? Buffer.concat([...partial, rest]) : rest;
                    partial = [];
                    start = end + 1;
                    this.advance(line);
                    onLine(line.toString('utf-8', 0, line.length - 1));
                }
                if (start < chunk.length) partial.push(chunk.subarray(start));
            }
            // Recorded before the unfinished line: it is read again only once the file changes.
            this.readSize = position;
            this.readMtimeMs = stat.mtimeMs;
            if (partial.length > 0) onLine(Buffer.concat(partial).toString('utf-8'));
            return true;
        } finally {
            await file.close();
        }
    }

    private advance(line: Buffer) {
        this.offset += line.length;
        // Copied: a view would keep its whole chunk in memory.
        this.guard = line.length >= GUARD_BYTES
            ? Buffer.from(line.subarray(line.length - GUARD_BYTES))
            : Buffer.concat([this.guard, line]).subarray(-GUARD_BYTES);
    }

    /** Whether the bytes before [offset] are still the ones that were read there. */
    private async guardHolds(file: FileHandle): Promise<boolean> {
        const length = this.guard.length;
        if (length === 0) return true;
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await file.read(buffer, 0, length, this.offset - length);
        return bytesRead === length && buffer.equals(this.guard);
    }
}

// Shell commands can contain entire files or scripts in a heredoc. Keep phone
// history and local display buffers bounded without modifying Codex's input.
const MAX_COMMAND_BYTES = 4 * 1024;
const TRUNCATED = '\n… [command truncated]';

export function commandPreview(command: unknown): { text: string; truncated: boolean } {
    const text = typeof command === 'string' ? command : Array.isArray(command) ? command.join(' ') : '';
    if (text.length <= MAX_COMMAND_BYTES && Buffer.byteLength(text) <= MAX_COMMAND_BYTES) {
        return { text, truncated: false };
    }

    // A bounded write stops at a UTF-8 character boundary and avoids retaining
    // the original string's backing store in long-lived message buffers.
    const prefix = Buffer.alloc(MAX_COMMAND_BYTES - Buffer.byteLength(TRUNCATED));
    const written = prefix.write(text);
    return { text: prefix.toString('utf8', 0, written) + TRUNCATED, truncated: true };
}

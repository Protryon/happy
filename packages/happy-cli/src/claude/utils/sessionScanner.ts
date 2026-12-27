import { InvalidateSync } from "@/utils/sync";
import { RawJSONLines, RawJSONLinesSchema } from "../types";
import { parseClaudeGoalStatusTranscriptEvent, type ClaudeGoalStatusTranscriptEvent } from "../claudeGoalStatus";
import { join } from "node:path";
import { logger } from "@/ui/logger";
import { startFileWatcher } from "@/modules/watcher/startFileWatcher";
import { getProjectPath } from "./path";
import { TranscriptTail } from "./transcriptTail";

/**
 * Known internal Claude Code event types that should be silently skipped.
 * These are written to session JSONL files by Claude Code but are not 
 * actual conversation messages - they're internal state/tracking events.
 */
const INTERNAL_CLAUDE_EVENT_TYPES = new Set([
    'file-history-snapshot',
    'change',
    'queue-operation',
]);

export type ScannerTranscriptEvent = ClaudeGoalStatusTranscriptEvent;

type SessionLogEntry =
    | { kind: 'message'; key: string; message: RawJSONLines }
    | { kind: 'transcript-event'; key: string; event: ScannerTranscriptEvent };

export async function createSessionScanner(opts: {
    sessionId: string | null,
    workingDirectory: string
    /** The environment Claude runs with, so the scanner reads the transcripts it writes. */
    env?: NodeJS.ProcessEnv
    onMessage: (message: RawJSONLines) => void
    onTranscriptEvent?: (event: ScannerTranscriptEvent) => void
    /**
     * How long the transcript's parent directory may stay unwatchable before
     * its watcher gives up. This does not bound a late transcript file.
     */
    missingFileTimeoutMs?: number
}) {

    // Resolve project directory
    const projectDir = getProjectPath(opts.workingDirectory, opts.env);

    // Finished, pending finishing and current session
    let finishedSessions = new Set<string>();
    let pendingSessions = new Set<string>();
    let currentSessionId: string | null = null;
    let watchers = new Map<string, (() => void)>();
    let processedEntryKeys = new Set<string>();
    // Sessions whose project directory stayed unwatchable. Their watcher gave
    // up, so do not keep re-creating it on every sync. A merely absent file is
    // watched through its parent directory and never enters this set.
    let deadSessions = new Set<string>();
    // How far each session's transcript has been read. Kept for good: a
    // session can be written to again long after another took over.
    let tails = new Map<string, TranscriptTail>();

    const tailOf = (sessionId: string): TranscriptTail => {
        let tail = tails.get(sessionId);
        if (!tail) {
            tail = new TranscriptTail(join(projectDir, `${sessionId}.jsonl`));
            tails.set(sessionId, tail);
        }
        return tail;
    };

    /** Marks what a transcript holds now as processed; the next sync goes on from there. */
    const markExisting = async (sessionId: string): Promise<number> => {
        // A tail of its own, taken over only when done: a sync may be reading the shared one.
        const tail = new TranscriptTail(join(projectDir, `${sessionId}.jsonl`));
        let count = 0;
        await readNewEntries(tail, sessionId, (entry) => {
            processedEntryKeys.add(entry.key);
            count++;
        });
        tails.set(sessionId, tail);
        return count;
    };

    // Mark existing entries as processed and start watching the initial session
    if (opts.sessionId) {
        const count = await markExisting(opts.sessionId);
        logger.debug(`[SESSION_SCANNER] Marked ${count} existing entries as processed from session ${opts.sessionId}`);
        // IMPORTANT: Also start watching the initial session file because Claude Code
        // may continue writing to it even after creating a new session with --resume
        // (agent tasks and other updates can still write to the original session file)
        currentSessionId = opts.sessionId;
    }

    // Main sync function
    const sync = new InvalidateSync(async () => {

        // Collect session ids - include ALL sessions that have watchers
        // This ensures we continue processing sessions that Claude Code may still write to
        let sessions: string[] = [];
        for (let p of pendingSessions) {
            if (!deadSessions.has(p)) {
                sessions.push(p);
            }
        }
        if (currentSessionId && !pendingSessions.has(currentSessionId) && !deadSessions.has(currentSessionId)) {
            sessions.push(currentSessionId);
        }
        // Also process sessions that have active watchers (they may still receive updates)
        for (let [sessionId] of watchers) {
            if (!sessions.includes(sessionId) && !deadSessions.has(sessionId)) {
                sessions.push(sessionId);
            }
        }

        // Process sessions
        for (let session of sessions) {
            let found = 0;
            let skipped = 0;
            let sentMessages = 0;
            let sentTranscriptEvents = 0;
            await readNewEntries(tailOf(session), session, (entry) => {
                found++;
                if (processedEntryKeys.has(entry.key)) {
                    skipped++;
                    return;
                }
                processedEntryKeys.add(entry.key);
                if (entry.kind === 'message') {
                    logger.debug(`[SESSION_SCANNER] Sending new message: type=${entry.message.type}, uuid=${entry.message.type === 'summary' ? entry.message.leafUuid : entry.message.uuid}`);
                    opts.onMessage(entry.message);
                    sentMessages++;
                } else {
                    logger.debug(`[SESSION_SCANNER] Sending new transcript event: type=${entry.event.type}, uuid=${entry.event.uuid}`);
                    opts.onTranscriptEvent?.(entry.event);
                    sentTranscriptEvents++;
                }
            });
            if (found > 0) {
                logger.debug(`[SESSION_SCANNER] Session ${session}: new=${found}, skipped=${skipped}, sentMessages=${sentMessages}, sentTranscriptEvents=${sentTranscriptEvents}`);
            }
        }

        // Move pending sessions to finished sessions (but keep processing them via watchers)
        for (let p of sessions) {
            if (pendingSessions.has(p)) {
                pendingSessions.delete(p);
                finishedSessions.add(p);
            }
        }

        // Update watchers for all sessions
        for (let p of sessions) {
            if (!watchers.has(p) && !deadSessions.has(p)) {
                logger.debug(`[SESSION_SCANNER] Starting watcher for session: ${p}`);
                watchers.set(p, startFileWatcher(
                    join(projectDir, `${p}.jsonl`),
                    () => { sync.invalidate(); },
                    {
                        missingFileTimeoutMs: opts.missingFileTimeoutMs,
                        onGaveUp: () => {
                            // The project directory stayed unwatchable. Tear
                            // down and blacklist the session so the collection
                            // loop does not resurrect the failed watcher.
                            logger.debug(`[SESSION_SCANNER] Session ${p} transcript unreachable (directory unwatchable) — dropping it`);
                            watchers.get(p)?.();
                            watchers.delete(p);
                            deadSessions.add(p);
                            pendingSessions.delete(p);
                        },
                    },
                ));
            }
        }
    });
    await sync.invalidateAndAwait();

    // Periodic sync
    const intervalId = setInterval(() => { sync.invalidate(); }, 3000);

    // Public interface
    return {
        cleanup: async () => {
            clearInterval(intervalId);
            // The final sync can create watchers, so flush and stop before
            // disposing the map. Otherwise cleanup can leak newly-created
            // directory watchers.
            await sync.invalidateAndAwait();
            sync.stop();
            for (let w of watchers.values()) {
                w();
            }
            watchers.clear();
        },
        onNewSession: async (sessionId: string, options?: { treatExistingAsProcessed?: boolean }) => {
            const wasDead = deadSessions.delete(sessionId);
            if (wasDead) {
                logger.debug(`[SESSION_SCANNER] Reviving previously-dropped session: ${sessionId}`);
            }
            if (currentSessionId === sessionId) {
                if (wasDead) {
                    // A re-announced current session may have been dropped
                    // while its directory was unavailable. Do not let the
                    // same-id fast path prevent its watcher from returning.
                    sync.invalidate();
                } else {
                    logger.debug(`[SESSION_SCANNER] New session: ${sessionId} is the same as the current session, skipping`);
                }
                return;
            }
            if (!wasDead && finishedSessions.has(sessionId)) {
                logger.debug(`[SESSION_SCANNER] New session: ${sessionId} is already finished, skipping`);
                return;
            }
            if (!wasDead && pendingSessions.has(sessionId)) {
                logger.debug(`[SESSION_SCANNER] New session: ${sessionId} is already pending, skipping`);
                return;
            }
            // When the caller already has these messages (typical for
            // happy-reconnect — the server holds the history from prior
            // turns and metadata.claudeSessionId simply hadn't propagated
            // by the time we built the scanner), pre-mark whatever is on
            // disk so the first invalidate() does not replay the entire
            // file as fresh user prompts. Without this, every previous
            // user message re-appears in the chat after reconnect.
            if (options?.treatExistingAsProcessed) {
                const count = await markExisting(sessionId);
                logger.debug(`[SESSION_SCANNER] Pre-marked ${count} existing entries as processed for new session ${sessionId}`);
            }
            if (currentSessionId) {
                pendingSessions.add(currentSessionId);
            }
            logger.debug(`[SESSION_SCANNER] New session: ${sessionId}`)
            currentSessionId = sessionId;
            sync.invalidate();
        },
    }
}

export type SessionScanner = ReturnType<typeof createSessionScanner>;


//
// Helpers
//

function messageKey(message: RawJSONLines): string {
    if (message.type === 'user') {
        return message.uuid;
    } else if (message.type === 'assistant') {
        return message.uuid;
    } else if (message.type === 'summary') {
        return 'summary: ' + message.leafUuid + ': ' + message.summary;
    } else if (message.type === 'system') {
        return message.uuid;
    } else {
        throw Error() // Impossible
    }
}

function transcriptEventKey(event: ScannerTranscriptEvent): string {
    return `event:${event.uuid}`;
}

/**
 * Hands the entries added to a session's transcript since [tail]'s last read
 * to [onEntry]: only valid conversation messages and recognized side-channel
 * events, silently skipping internal events. An error thrown by [onEntry]
 * stops the read and is thrown on.
 */
async function readNewEntries(tail: TranscriptTail, sessionId: string, onEntry: (entry: SessionLogEntry) => void): Promise<void> {
    let failed: { error: unknown } | null = null;
    try {
        await tail.read((line) => {
            const entry = parseEntry(line);
            if (!entry) return;
            try {
                onEntry(entry);
            } catch (error) {
                failed = { error };
                throw error;
            }
        });
    } catch (error) {
        if (failed) throw error;
        // Not there yet, or not readable now: nothing new.
        logger.debug(`[SESSION_SCANNER] Session file of ${sessionId} not read: ${error}`);
    }
}

function parseEntry(line: string): SessionLogEntry | null {
    try {
        if (line.trim() === '') {
            return null;
        }
        let message = JSON.parse(line);

        // Silently skip known internal Claude Code events
        // These are state/tracking events, not conversation messages
        if (message.type && INTERNAL_CLAUDE_EVENT_TYPES.has(message.type)) {
            return null;
        }

        const transcriptEvent = parseClaudeGoalStatusTranscriptEvent(message);
        if (transcriptEvent) {
            return { kind: 'transcript-event', key: transcriptEventKey(transcriptEvent), event: transcriptEvent };
        }

        let parsed = RawJSONLinesSchema.safeParse(message);
        if (!parsed.success) {
            // Unknown message types are silently skipped
            return null;
        }
        return { kind: 'message', key: messageKey(parsed.data), message: parsed.data };
    } catch (e) {
        logger.debug(`[SESSION_SCANNER] Error processing message: ${e}`);
        return null;
    }
}

/**
 * Files the user attached in the app, other than the pictures an agent sees
 * in its prompt: each is saved on this computer, and the prompt says where,
 * so the agent opens it with its own tools.
 */

import { mkdirSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

import { detectSupportedImageType } from '@/codex/utils/imageInput';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';
import type { PendingAttachment } from '@/utils/MessageQueue2';

/** Set in a session's metadata, so the app offers any file and not only pictures. */
export const ACCEPTS_FILES = { acceptsFiles: true } as const;

const MAX_NAME_BYTES = 120;

/** Where one session's files go: `~/.happy/attachments/<session id>`. */
export function sessionAttachmentsDir(sessionId: string): string {
    return join(configuration.happyHomeDir, 'attachments', sessionId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'session');
}

/** [sessionAttachmentsDir], made if missing; undefined when it can't be. */
export function ensureSessionAttachmentsDir(sessionId: string): string | undefined {
    const dir = sessionAttachmentsDir(sessionId);
    try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        return dir;
    } catch (error) {
        logger.debug('[attachments] Could not create the attachments directory', { error });
        return undefined;
    }
}

/** The name's last path part, safe as a file name and on one line of a prompt. */
export function safeFileName(name: string): string {
    const leaf = name.split(/[\\/]/).filter(Boolean).at(-1) ?? '';
    const clean = leaf
        .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
        .replace(/[<>:"|?*`]/g, '_')
        .replace(/^[\s.]+|[\s.]+$/g, '');
    if (!clean) return 'attachment';
    const extension = extname(clean);
    const ending = Buffer.byteLength(extension) <= 20 ? extension : '';
    let stem = clean.slice(0, clean.length - ending.length);
    while (Buffer.byteLength(stem) + Buffer.byteLength(ending) > MAX_NAME_BYTES) {
        stem = [...stem].slice(0, -1).join('');
    }
    return stem + ending;
}

/** Never overwrites: a second `report.pdf` is `report-2.pdf`. */
async function saveNew(dir: string, name: string, data: Uint8Array): Promise<string> {
    const extension = extname(name);
    const stem = name.slice(0, name.length - extension.length);
    for (let n = 1; ; n++) {
        const path = join(dir, n === 1 ? name : `${stem}-${n}${extension}`);
        try {
            await writeFile(path, data, { mode: 0o600, flag: 'wx' });
            return path;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
    }
}

export type MessageWithFiles = {
    /** The user's words, then a line for each saved file. */
    text: string;
    /** What goes into the prompt itself. */
    images: PendingAttachment[];
    /** Files that could not be saved, by name. */
    failed: string[];
};

/** Saves a message's files other than pictures, and names them in its text. */
export async function saveFileAttachments(
    text: string,
    attachments: PendingAttachment[],
    sessionId: string,
): Promise<MessageWithFiles> {
    const images: PendingAttachment[] = [];
    const failed: string[] = [];
    const lines: string[] = [];
    const dir = sessionAttachmentsDir(sessionId);
    for (const attachment of attachments) {
        if (detectSupportedImageType(attachment.data)) {
            images.push(attachment);
            continue;
        }
        const name = safeFileName(attachment.name);
        try {
            await mkdir(dir, { recursive: true, mode: 0o700 });
            const path = await saveNew(dir, name, attachment.data);
            lines.push(`[Attached file, saved on this computer: ${path} (${attachment.data.length} bytes)]`);
        } catch (error) {
            logger.debug('[attachments] Could not save an attached file', { error });
            failed.push(name);
        }
    }
    if (lines.length === 0) return { text, images, failed };
    return { text: [text, lines.join('\n')].filter((part) => part.trim()).join('\n\n'), images, failed };
}

export function filesNotSavedMessage(failed: string[]): string {
    return `Could not save ${failed.join(', ')} on this computer, so the agent did not get it.`;
}

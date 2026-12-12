/**
 * Codex's live model list, in the shape the apps' pickers read.
 *
 * Codex publishes its models over the app-server (`model/list`): ids, names,
 * and the reasoning efforts each runs. Sessions and the daemon put that list
 * in metadata (`codexModels`) so a model Codex adds reaches the apps' pickers
 * without an app release.
 */

import type { CodexModelOption } from '@/api/types';
import { logger } from '@/ui/logger';

import { CodexAppServerClient } from './codexAppServerClient';
import type { CodexModel } from './codexAppServerTypes';

/**
 * The picker rows for Codex's models, in Codex's order, hidden ones left out.
 * Codex names models "GPT-6.3-Astra"; the apps have always written
 * "GPT-6.3 Astra", so the hyphen after a version number becomes a space.
 */
export function codexModelOptions(models: CodexModel[]): CodexModelOption[] {
    return models
        .filter((model) => !model.hidden)
        .map((model) => ({
            id: model.model || model.id,
            name: model.displayName.replace(/(\d)-(?=[A-Za-z])/g, '$1 '),
            ...(model.description ? { description: model.description } : {}),
            efforts: model.supportedReasoningEfforts.map((effort) => effort.reasoningEffort),
            ...(model.defaultReasoningEffort ? { defaultEffort: model.defaultReasoningEffort } : {}),
        }));
}

/**
 * Asks a short-lived Codex app-server for its models: the daemon's view of
 * the machine's own login, for the new-session picker. Null when Codex is
 * missing, too old for the app-server, or does not answer.
 */
export async function fetchCodexModelOptions(): Promise<CodexModelOption[] | null> {
    const client = new CodexAppServerClient();
    try {
        await client.connect();
        return codexModelOptions(await client.listModels());
    } catch (error) {
        logger.debug('[codex models] Could not list Codex models:', error);
        return null;
    } finally {
        await client.disconnect().catch(() => {});
    }
}

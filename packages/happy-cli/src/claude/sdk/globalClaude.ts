/**
 * Resolve the globally installed Claude Code CLI for remote (SDK) mode.
 *
 * Fork-only: upstream lets the agent SDK spawn the native binary bundled in
 * @anthropic-ai/claude-agent-sdk, which pins remote sessions to whatever Claude
 * Code version the SDK shipped with. Local mode already runs the global CLI
 * (scripts/claude_local_launcher.cjs), so use the same lookup here and let the
 * installed CLI's own auto-updater keep both modes on the latest release.
 *
 * Set HAPPY_CLAUDE_BUNDLED=1 to go back to the SDK's bundled binary.
 */

import { createRequire } from 'node:module'
import { join } from 'node:path'
import { projectPath } from '@/projectPath'
import { logger } from '@/ui/logger'

let cached: string | null | undefined

export function resolveGlobalClaudeExecutable(): string | undefined {
    if (process.env.HAPPY_CLAUDE_BUNDLED === '1') return undefined
    if (cached !== undefined) return cached ?? undefined

    try {
        const require = createRequire(import.meta.url)
        const utils = require(join(projectPath(), 'scripts', 'claude_version_utils.cjs'))
        const found: { path: string, source: string } | null = utils.findGlobalClaudeCliPath()
        cached = found?.path ?? null
        logger.debug(`[claude] remote mode executable: ${cached ?? 'bundled (no global CLI found)'}${found ? ` from ${found.source}` : ''}`)
    } catch (e) {
        logger.debug('[claude] global CLI lookup failed, using bundled binary', e)
        cached = null
    }
    return cached ?? undefined
}

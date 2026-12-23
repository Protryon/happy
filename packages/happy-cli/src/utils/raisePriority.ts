import { constants, setPriority } from 'node:os'

/**
 * On Windows, keep the daemon and the session relays answering while builds use every processor.
 * They need little time themselves, and what they start (Claude, Codex, shells) runs at normal priority:
 * Windows does not pass a raised priority on. Elsewhere raising it needs root and children would inherit it.
 */
export function raisePriority(platform: NodeJS.Platform = process.platform, set: typeof setPriority = setPriority): void {
  if (platform !== 'win32') return
  try {
    set(constants.priority.PRIORITY_HIGH)
  } catch {
    // Happy works at normal priority too.
  }
}

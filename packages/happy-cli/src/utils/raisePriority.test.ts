import { constants } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import { raisePriority } from './raisePriority'

describe('raisePriority', () => {
  it('raises this process on Windows only', () => {
    const set = vi.fn()
    raisePriority('win32', set)
    expect(set).toHaveBeenCalledExactlyOnceWith(constants.priority.PRIORITY_HIGH)
    raisePriority('linux', set)
    raisePriority('darwin', set)
    expect(set).toHaveBeenCalledTimes(1)
  })

  it('goes on when Windows refuses', () => {
    expect(() => raisePriority('win32', () => { throw new Error('EACCES') })).not.toThrow()
  })
})

import { describe, expect, it } from 'vitest'
import { usagePromptFor } from '../src/main/pi/usage-probes'

const xaiUsage = [{ name: 'xai-usage' }]

describe('usagePromptFor', () => {
  it('asks pi-xai-oauth for status when the active provider is xai or xai-auth', () => {
    expect(usagePromptFor('xai', xaiUsage)).toBe('/xai-usage status on')
    expect(usagePromptFor('xai-auth', xaiUsage)).toBe('/xai-usage status on')
  })

  it('stays quiet for another provider even if the command is installed', () => {
    expect(usagePromptFor('openai', xaiUsage)).toBeNull()
    expect(usagePromptFor('p', xaiUsage)).toBeNull()
  })

  it('stays quiet when the extension did not register the command', () => {
    expect(usagePromptFor('xai', [])).toBeNull()
    expect(usagePromptFor('xai', [{ name: 'other' }])).toBeNull()
  })
})

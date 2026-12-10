import { afterEach, expect, test } from 'bun:test'
import { cleanGitEnv } from './copier.ts'

const AGENT_KEYS = ['AGENT', 'AI_AGENT', 'CLAUDECODE']
const saved = AGENT_KEYS.map((key) => [key, process.env[key]] as const)

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

test('hermetic test env drops agent-session variables so bun output matches CI', () => {
  for (const key of AGENT_KEYS) process.env[key] = '1'
  const env = cleanGitEnv()
  for (const key of AGENT_KEYS) expect(env[key]).toBeUndefined()
})

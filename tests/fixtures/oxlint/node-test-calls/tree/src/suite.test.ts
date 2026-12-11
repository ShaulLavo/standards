import { describe, test } from 'node:test'

async function settle(): Promise<void> {}

describe('suite', () => {
  test('case', async () => {
    await settle()
  })
})

test('top level', async () => {
  settle()
})

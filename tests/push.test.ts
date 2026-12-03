import { setTimeout } from 'node:timers/promises'
import { HistoryStack } from '../src/history-stack'
import { createTypewriter } from './utils'

it('rejects the push whose apply function throws', async () => {
  const history = new HistoryStack({ limit: 5 })

  await expect(
    history.push(() => {
      throw new Error('boom')
    }),
  ).rejects.toThrow('boom')
})

it('recovers after a push whose apply function throws', async () => {
  const history = new HistoryStack({ limit: 5 })
  const writer = createTypewriter()

  await expect(
    history.push(() => {
      throw new Error('boom')
    }),
  ).rejects.toThrow('boom')

  await expect(history.push(writer.type('o'))).resolves.toBeUndefined()
  expect(writer.word).toBe('o')

  await expect(history.undo()).resolves.toBe(true)
  expect(writer.word).toBe('')
})

it('removes the entry whose apply function throws from the history', async () => {
  const history = new HistoryStack({ limit: 5 })
  const writer = createTypewriter()

  await history.push(writer.type('o'))

  await expect(
    history.push(() => {
      throw new Error('boom')
    }),
  ).rejects.toThrow('boom')

  expect(history.size).toBe(1)

  await expect(history.undo()).resolves.toBe(true)
  expect(writer.word).toBe('')

  await expect(
    history.undo(),
    'Must have nothing to undo past the only valid entry',
  ).resolves.toBe(false)
})

it('keeps the entry whose pending undo was aborted by a push', async () => {
  const history = new HistoryStack({ limit: 5 })
  const writer = createTypewriter()

  await history.push(async (args) => {
    const revert = await writer.type('1')(args)

    return async (args) => {
      await setTimeout(10)

      if (!args.signal.aborted) {
        await revert?.(args)
      }
    }
  })

  // Push a new change while the undo is still pending.
  const pendingUndo = history.undo()
  await history.push(writer.type('2'))

  await expect(pendingUndo, 'Must abort the pending undo').resolves.toBe(false)
  expect(writer.word).toBe('12')
  expect(history.size).toBe(2)

  // The entry whose undo was aborted is still applied and can be undone.
  await expect.soft(history.undo()).resolves.toBe(true)
  expect(writer.word).toBe('1')
  await expect.soft(history.undo()).resolves.toBe(true)
  expect(writer.word).toBe('')
})

it('pushes entries in environments without "crypto.randomUUID"', async () => {
  // E.g. browsers do not expose it in non-secure contexts.
  vi.stubGlobal('crypto', {})

  try {
    const history = new HistoryStack({ limit: 5 })
    const writer = createTypewriter()

    await history.push(writer.type('o'))
    expect(writer.word).toBe('o')
  } finally {
    vi.unstubAllGlobals()
  }
})

it('keeps the redo history if the pushed entry is skipped', async () => {
  const history = new HistoryStack({ limit: 5 })
  const writer = createTypewriter()

  await history.push(writer.type('1'))
  await history.undo()

  await history.push(() => null)
  expect(history.size).toBe(1)
  expect(history.canRedo()).toBe(true)

  await expect(history.redo()).resolves.toBe(true)
  expect(writer.word).toBe('1')
})

it('keeps the redo history if the pushed entry throws', async () => {
  const history = new HistoryStack({ limit: 5 })
  const writer = createTypewriter()

  await history.push(writer.type('1'))
  await history.undo()

  await expect(
    history.push(() => {
      throw new Error('boom')
    }),
  ).rejects.toThrow('boom')
  expect(history.size).toBe(1)
  expect(history.canRedo()).toBe(true)

  await expect(history.redo()).resolves.toBe(true)
  expect(writer.word).toBe('1')
})

it('discards the redo history before notifying about the pushed entry', async () => {
  const canRedo = vi.fn<(value: boolean) => void>()
  const history = new HistoryStack({
    limit: 5,
    onChange: () => canRedo(history.canRedo()),
  })
  const writer = createTypewriter()

  await history.push(writer.type('1'))
  await history.undo()
  canRedo.mockClear()

  await history.push(writer.type('2'))
  expect(canRedo.mock.calls).toEqual([[false]])
  expect(history.size).toBe(1)
})

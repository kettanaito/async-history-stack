import { setTimeout } from 'node:timers/promises'
import { HistoryStack, type HistoryStackApplyFunction } from '../src'
import { createTypewriter } from './utils'

/**
 * Creates a slow entry that ignores the abort signal
 * and always runs to completion.
 */
function createSlowEntry(
  writer: ReturnType<typeof createTypewriter>,
  value: string,
): HistoryStackApplyFunction {
  return async (args) => {
    await setTimeout(10)
    const revert = await writer.type(value)(args)

    return async (args) => {
      await setTimeout(10)
      await revert?.(args)
    }
  }
}

/**
 * Creates a slow entry that cancels itself by throwing
 * once the abort signal fires (e.g. like `fetch` does).
 */
function createCancellableEntry(
  writer: ReturnType<typeof createTypewriter>,
  value: string,
): HistoryStackApplyFunction {
  return async (args) => {
    await setTimeout(10, undefined, { signal: args.signal })
    const revert = await writer.type(value)(args)

    return async (args) => {
      await setTimeout(10, undefined, { signal: args.signal })
      await revert?.(args)
    }
  }
}

it('reverts a redo that completes despite being aborted by an undo', async () => {
  const history = new HistoryStack({ limit: 5 })
  const writer = createTypewriter()

  await history.push(createSlowEntry(writer, '1'))
  await history.undo()
  expect(writer.word).toBe('')

  const pendingRedo = history.redo()
  await setTimeout(5)
  const pendingUndo = history.undo()

  await expect.soft(pendingRedo).resolves.toBe(false)
  await expect.soft(pendingUndo).resolves.toBe(true)
  expect(writer.word, 'Must revert the completed redo').toBe('')

  await expect.soft(history.redo()).resolves.toBe(true)
  expect(writer.word, 'Must not apply the change twice').toBe('1')
})

it('re-applies an undo that completes despite being aborted by a redo', async () => {
  const history = new HistoryStack({ limit: 5 })
  const writer = createTypewriter()

  await history.push(createSlowEntry(writer, '1'))
  await history.push(createSlowEntry(writer, '2'))
  expect(writer.word).toBe('12')

  const pendingUndo = history.undo()
  await setTimeout(5)
  const pendingRedo = history.redo()

  await expect.soft(pendingUndo).resolves.toBe(false)
  await expect.soft(pendingRedo).resolves.toBe(true)
  expect(writer.word, 'Must re-apply the completed undo').toBe('12')

  await expect.soft(history.undo()).resolves.toBe(true)
  expect(writer.word, 'Must not revert the change twice').toBe('1')
})

it('does not overlap an aborted undo with the redo that aborted it', async () => {
  const history = new HistoryStack({ limit: 5 })
  const log: Array<string> = []

  await history.push(() => {
    log.push('apply')

    return async () => {
      log.push('revert:start')
      await setTimeout(10)
      log.push('revert:end')
    }
  })
  log.length = 0

  const pendingUndo = history.undo()
  await setTimeout(5)
  await history.redo()
  await pendingUndo

  expect(log).toEqual(['revert:start', 'revert:end', 'apply'])
})

it('does not revert a redo that cancels itself when aborted by an undo', async () => {
  const history = new HistoryStack({ limit: 5 })
  const writer = createTypewriter()

  await history.push(createCancellableEntry(writer, '1'))
  await history.push(createCancellableEntry(writer, '2'))
  await history.undo()
  expect(writer.word).toBe('1')

  const pendingRedo = history.redo()
  await setTimeout(5)
  const pendingUndo = history.undo()

  await expect
    .soft(pendingRedo, 'Must not reject the cancelled redo')
    .resolves.toBe(false)
  await expect
    .soft(pendingUndo, 'Must have nothing left to undo')
    .resolves.toBe(false)
  expect(writer.word, 'Must not revert the change twice').toBe('1')
  expect(history.size, 'Must keep the cancelled entry').toBe(2)

  await expect.soft(history.redo()).resolves.toBe(true)
  expect(writer.word).toBe('12')
})

it('does not re-apply an undo that cancels itself when aborted by a redo', async () => {
  const history = new HistoryStack({ limit: 5 })
  const writer = createTypewriter()

  await history.push(createCancellableEntry(writer, '1'))
  await history.push(createCancellableEntry(writer, '2'))

  const pendingUndo = history.undo()
  await setTimeout(5)
  const pendingRedo = history.redo()

  await expect
    .soft(pendingUndo, 'Must not reject the cancelled undo')
    .resolves.toBe(false)
  await expect
    .soft(pendingRedo, 'Must have nothing left to redo')
    .resolves.toBe(false)
  expect(writer.word, 'Must not apply the change twice').toBe('12')

  await expect.soft(history.undo()).resolves.toBe(true)
  expect(writer.word).toBe('1')
})

it('does not reject a pending push that cancels itself when aborted by an undo', async () => {
  const history = new HistoryStack({ limit: 5 })
  const writer = createTypewriter()

  const pendingPush = history.push(createCancellableEntry(writer, '1'))
  await setTimeout(5)

  await expect.soft(history.undo()).resolves.toBe(false)
  await expect.soft(pendingPush).resolves.toBeUndefined()
  expect(writer.word).toBe('')

  await expect.soft(history.redo()).resolves.toBe(true)
  expect(writer.word).toBe('1')
})

it('reverts the applied children of a merged push aborted mid-way', async () => {
  const history = new HistoryStack({ limit: 5 })
  const writer = createTypewriter()

  const pendingPush = history.push(
    history.merge(writer.type('1'), createSlowEntry(writer, '2')),
  )
  await setTimeout(5)
  expect(writer.word).toBe('1')

  await history.undo()
  await pendingPush
  expect(writer.word, 'Must not keep a partially applied change').toBe('')

  await expect.soft(history.redo()).resolves.toBe(true)
  expect(writer.word, 'Must not apply any child twice').toBe('12')
})

it('reverts the applied children of a merged redo aborted mid-way', async () => {
  const history = new HistoryStack({ limit: 5 })
  const writer = createTypewriter()

  await history.push(
    history.merge(writer.type('1'), createSlowEntry(writer, '2')),
  )
  await history.undo()
  expect(writer.word).toBe('')

  const pendingRedo = history.redo()
  await setTimeout(5)
  expect(writer.word).toBe('1')

  await history.undo()
  await pendingRedo
  expect(writer.word, 'Must not keep a partially applied change').toBe('')

  await expect.soft(history.redo()).resolves.toBe(true)
  expect(writer.word, 'Must not apply any child twice').toBe('12')
})

it('reverts every child of a merged undo aborted mid-way', async () => {
  const history = new HistoryStack({ limit: 5 })
  const writer = createTypewriter()

  await history.push(
    history.merge(
      createCancellableEntry(writer, '1'),
      createCancellableEntry(writer, '2'),
    ),
  )
  expect(writer.word).toBe('12')

  // Abort the undo after the first child has been reverted.
  const pendingUndo = history.undo()
  await setTimeout(15)
  const pendingRedo = history.redo()

  await pendingUndo
  await expect.soft(pendingRedo).resolves.toBe(true)
  expect(writer.word, 'Must not apply any child twice').toBe('12')

  await expect.soft(history.undo()).resolves.toBe(true)
  expect(writer.word, 'Must not keep a partially reverted change').toBe('')
})

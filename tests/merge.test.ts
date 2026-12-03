import { HistoryStack } from '../src'
import { createTypewriter } from './utils'

it('merges multiple entries into one', async () => {
  const history = new HistoryStack({ limit: 5 })
  const writer = createTypewriter()

  await history.push(
    history.merge(writer.type('1'), writer.type('2'), writer.type('3')),
  )

  expect(writer.word).toBe('123')
  expect(history.size).toBe(1)

  await expect.soft(history.undo()).resolves.toBe(true)
  expect(writer.word).toBe('')
  await expect.soft(history.undo()).resolves.toBe(false)
  expect(writer.word).toBe('')

  await expect.soft(history.redo()).resolves.toBe(true)
  expect(writer.word).toBe('123')
  await expect.soft(history.redo()).resolves.toBe(false)
  expect(writer.word).toBe('123')
})

it('merges regular and composed entries', async () => {
  const history = new HistoryStack({ limit: 5 })
  const writer = createTypewriter()

  await history.push(history.merge(writer.type('1'), writer.type('2')))
  await history.push(writer.type('3'))

  expect(writer.word).toBe('123')
  expect(history.size).toBe(2)

  await expect.soft(history.undo()).resolves.toBe(true)
  expect(writer.word).toBe('12')
  await expect.soft(history.undo()).resolves.toBe(true)
  expect(writer.word).toBe('')
  await expect.soft(history.undo()).resolves.toBe(false)
  expect(writer.word).toBe('')

  await expect.soft(history.redo()).resolves.toBe(true)
  expect(writer.word).toBe('12')
  await expect.soft(history.redo()).resolves.toBe(true)
  expect(writer.word).toBe('123')
  await expect.soft(history.redo()).resolves.toBe(false)
  expect(writer.word).toBe('123')
})

it('does not produce an entry if all child entries were skipped', async () => {
  const history = new HistoryStack({ limit: 5 })
  const writer = createTypewriter()

  await history.push(
    history.merge(
      () => null,
      () => null,
    ),
  )
  expect(writer.word).toBe('')
  expect(history.size).toBe(0)
})

it('produces an entry if at least one child entry was not skipped', async () => {
  const history = new HistoryStack({ limit: 5 })
  const writer = createTypewriter()

  await history.push(
    history.merge(
      () => null,
      writer.type('1'),
      () => null,
    ),
  )
  expect(writer.word).toBe('1')
  expect(history.size).toBe(1)

  await expect.soft(history.undo()).resolves.toBe(true)
  expect(writer.word).toBe('')
  await expect.soft(history.undo()).resolves.toBe(false)

  await expect.soft(history.redo()).resolves.toBe(true)
  expect(writer.word).toBe('1')
  await expect.soft(history.redo()).resolves.toBe(false)
})

it('reverts the applied child entries if a later child entry throws', async () => {
  const history = new HistoryStack({ limit: 5 })
  const writer = createTypewriter()

  await expect(
    history.push(
      history.merge(writer.type('1'), writer.type('2'), () => {
        throw new Error('boom')
      }),
    ),
  ).rejects.toThrow('boom')

  expect(writer.word, 'Must not keep a partially applied change').toBe('')
  expect(history.size).toBe(0)
})

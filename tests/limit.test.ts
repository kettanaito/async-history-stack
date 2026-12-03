import { HistoryStack } from '../src'
import { createTypewriter } from './utils'

it.each([0, -1, NaN])('throws if the limit is %d', (limit) => {
  expect(() => new HistoryStack({ limit })).toThrow(
    `Failed to create a history stack: expected "limit" to be a positive number but got ${limit}`,
  )
})

it('discards the oldest entries past the limit', async () => {
  const history = new HistoryStack({ limit: 2 })
  const writer = createTypewriter()

  await history.push(writer.type('1'))
  await history.push(writer.type('2'))
  await history.push(writer.type('3'))
  expect(history.size).toBe(2)

  await expect(history.undo()).resolves.toBe(true)
  await expect(history.undo()).resolves.toBe(true)
  await expect(history.undo()).resolves.toBe(false)
  expect(writer.word).toBe('1')
})

it('does not count the discarded redo history toward the limit', async () => {
  const history = new HistoryStack({ limit: 2 })
  const writer = createTypewriter()

  await history.push(writer.type('1'))
  await history.push(writer.type('2'))
  await history.undo()
  await history.push(writer.type('3'))
  expect(history.size).toBe(2)

  await expect(history.undo()).resolves.toBe(true)
  await expect(history.undo()).resolves.toBe(true)
  expect(writer.word).toBe('')
})

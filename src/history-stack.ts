import { invariant } from 'outvariant'

export interface HistoryStackInit {
  /**
   * Maximum number of history entries.
   */
  limit: number

  /**
   * Automatically merge history entries pushed within the given window (ms).
   * @default 0
   */
  autoMergeWithin?: number

  /**
   * Listen to changes in the history stack.
   * This includes `.push()`, `.undo()`, and `.redo()` as long
   * as the history entry wasn't skipped (returned `null`).
   */
  onChange?: () => void
}

export class HistoryStack {
  #stack: Array<HistoryStackEntry>
  #size: number
  #pendingExecution?: PendingExecution
  #latestTimestamp: number
  #batchWindow: number
  #pendingBatch: Array<HistoryStackApplyFunction>
  #batchTimer?: number
  #batchPromise: PromiseWithResolvers<void>
  #batchExecution?: Promise<void>
  #batchId: number
  #onChange?: () => void

  constructor(init: HistoryStackInit) {
    invariant(
      init.limit >= 1,
      'Failed to create a history stack: expected "limit" to be a positive number but got %s',
      init.limit,
    )

    this.#size = init.limit
    this.#batchWindow = init.autoMergeWithin ?? 0
    this.#onChange = init.onChange

    this.#stack = []
    this.#latestTimestamp = 0

    this.#pendingBatch = []
    this.#batchPromise = Promise.withResolvers()
    this.#batchId = 0
  }

  /**
   * Timestamp of the latest completed change.
   */
  public get timestamp(): number {
    return this.#latestTimestamp
  }

  /**
   * Total count of all history entries in this stack.
   */
  public get size(): number {
    return this.#stack.length
  }

  /**
   * Clear this history stack.
   * Optionally, abort any pending operations.
   */
  public clear(abortPending = false): void {
    if (abortPending && this.#pendingExecution) {
      this.#abortExecutionChain(this.#pendingExecution.chain)
      this.#pendingExecution = undefined
    }

    if (abortPending) {
      this.#cancelBatch()
    }

    this.#stack.length = 0
    this.#latestTimestamp = 0
  }

  /**
   * Register a new history entry.
   */
  public async push(applyFn: HistoryStackApplyFunction): Promise<void> {
    if (this.#batchWindow > 0) {
      this.#pendingBatch.push(applyFn)

      if (!this.#batchTimer) {
        const batchId = this.#batchId

        this.#batchTimer = setTimeout(
          () => this.#batchPromise.resolve(),
          this.#batchWindow,
        )

        this.#batchExecution = this.#batchPromise.promise.then(async () => {
          if (batchId !== this.#batchId) {
            return
          }

          const batchedApplyChange = await this.#mergeBatch()

          if (batchedApplyChange) {
            await this.#pushAndExecute(batchedApplyChange)
          }
        })
      }

      return this.#batchExecution
    }

    await this.#pushAndExecute(applyFn)
  }

  /**
   * Undo the latest change.
   * @returns True if the change has been undone, false otherwise.
   */
  public async undo(): Promise<boolean> {
    const entry = this.#stack[this.#getPosition()]

    if (!entry) {
      return false
    }

    return this.#execute('revert', entry)
  }

  /**
   * Redo the previous change.
   * @returns `true` if the change has been redone, `false` otherwise.
   */
  public async redo(): Promise<boolean> {
    const entry = this.#stack[this.#getPosition() - 1]

    if (!entry) {
      return false
    }

    return this.#execute('apply', entry)
  }

  /**
   * Whether there is at least one change that can be undone.
   * @note Derived from the actual entry state, not the optimistic
   * position, so a pending or aborted undo/redo is reflected correctly.
   */
  public canUndo(): boolean {
    return this.#stack.some((entry) => {
      // `applied` only becomes `true` after a successful apply and only
      // `false` after a successful revert, so an applied entry is always
      // something that can be reverted. Skipped entries are pending
      // removal and never count.
      return !entry.skipped && entry.applied
    })
  }

  /**
   * Whether there is at least one change that can be redone.
   * @note Derived from the actual entry state, not the optimistic
   * position, so a pending or aborted undo/redo is reflected correctly.
   */
  public canRedo(): boolean {
    return this.#stack.some((entry) => {
      return (
        !entry.skipped &&
        !entry.applied &&
        entry.readyState === HistoryStackEntry.DONE
      )
    })
  }

  /**
   * Merge multiple history entries into one so they can be undone/redone
   * as a single history entry.
   * @note Merged functions are executed *sequentially*.
   */
  public merge(
    ...applyFns: Array<HistoryStackApplyFunction>
  ): HistoryStackApplyFunction {
    return async ({ signal }) => {
      const reverts: Array<HistoryStackRevertFunction> = []

      const revertMerged = async () => {
        /**
         * @note Merged changes are reverted as a whole. Never abort
         * the revert mid-way since that leaves a partial change behind.
         */
        const { signal } = new AbortController()

        /**
         * @note Revert the changes in the same, NOT reversed order.
         * This ensures that order-sensitive operations are reverted correctly
         * (e.g. first applied -> first reversed).
         */
        for (let i = 0; i < reverts.length; i++) {
          await reverts[i]({ signal })
        }
      }

      try {
        for (const applyFn of applyFns) {
          const revertFn = await applyFn({ signal })

          if (revertFn != null) {
            reverts.push(revertFn)
          }

          signal.throwIfAborted()
        }
      } catch (error) {
        // A failed or aborted merge must not leave its applied children behind.
        await revertMerged()
        throw error
      }

      // Skip the merged entry if none of its children produced a change.
      if (reverts.length === 0) {
        return null
      }

      return revertMerged
    }
  }

  async #mergeBatch(): Promise<HistoryStackApplyFunction | undefined> {
    const batch = this.#pendingBatch

    this.#pendingBatch = []
    clearTimeout(this.#batchTimer)
    this.#batchTimer = undefined
    this.#batchPromise = Promise.withResolvers()
    this.#batchExecution = undefined
    this.#batchId++

    if (batch.length === 0) {
      return
    }

    return this.merge(...batch)
  }

  #cancelBatch(): void {
    if (!this.#batchTimer) {
      return
    }

    this.#pendingBatch = []
    clearTimeout(this.#batchTimer)
    this.#batchTimer = undefined
    this.#batchExecution = undefined
    this.#batchId++
    this.#batchPromise.resolve()
    this.#batchPromise = Promise.withResolvers()
  }

  async #pushAndExecute(applyFn: HistoryStackApplyFunction): Promise<void> {
    const entry = new HistoryStackEntry(applyFn)

    entry.onReadyStateChange = () => {
      if (entry.timestamp > this.#latestTimestamp) {
        this.#latestTimestamp = entry.timestamp
      }

      if (entry.applied) {
        this.#discardRedoEntries(entry)

        // Keep the stack within the desired size.
        this.#stack.splice(this.#size)
      }
    }

    this.#stack.unshift(entry)

    await this.#execute('apply', entry)
  }

  /**
   * Get the position of the entry to undo next.
   * The entry to redo next is the one right before it.
   */
  #getPosition(): number {
    const pendingExecution = this.#pendingExecution

    /**
     * @note While there are pending executions, the position is relative
     * to the latest of them: a pending undo is followed by the next entry
     * while a pending redo or push is the next one to be undone itself.
     */
    if (pendingExecution) {
      const pendingPosition = this.#stack.indexOf(pendingExecution.entry)

      return pendingExecution.command === 'revert'
        ? pendingPosition + 1
        : pendingPosition
    }

    const position = this.#stack.findIndex((entry) => {
      return entry.applied
    })

    return position === -1 ? this.#stack.length : position
  }

  #execute(
    command: 'apply' | 'revert',
    entry: HistoryStackEntry,
  ): Promise<boolean> {
    const pendingExecution = this.#pendingExecution
    const isInterrupting =
      pendingExecution != null && pendingExecution.command !== command

    if (isInterrupting) {
      this.#abortExecutionChain(pendingExecution.chain)
    }

    const chain: ExecutionChain =
      pendingExecution && !isInterrupting
        ? pendingExecution.chain
        : { aborted: false, activeEntry: entry }

    const execute = async (canExecute: boolean): Promise<boolean> => {
      // Never execute entries whose chain was aborted while
      // they were waiting for their turn.
      if (!canExecute || chain.aborted) {
        return false
      }

      chain.activeEntry = entry

      const result =
        command === 'apply' ? await entry.apply() : await entry.revert()

      if (entry.skipped) {
        /**
         * Delete history entries that were skipped
         * (i.e. returned `null` instead of the revert function).
         */
        this.#removeEntry(entry)
      } else {
        this.#onChange?.()
      }

      return result
    }

    /**
     * @note Executions run one after another. An execution interrupting
     * the opposite command lets the aborted one settle first, then acts
     * on what has actually happened.
     */
    const promise = pendingExecution
      ? pendingExecution.promise.then(
          (completed) => execute(isInterrupting || completed),
          /**
           * @note A failed apply must not block subsequent, unrelated
           * entries. A failed revert halts the chain since the state
           * it left behind is unknown.
           */
          () => execute(isInterrupting || command === 'apply'),
        )
      : execute(true)

    promise.catch(() => {
      // A failed apply never happened: remove its entry from the history.
      if (command === 'apply') {
        this.#removeEntry(entry)
      }
    })

    this.#trackExecution({ command, entry, promise, chain })
    return promise
  }

  /**
   * Track the given execution as pending, and stop tracking it once
   * it settles. Subsequent executions only chain onto in-flight ones;
   * a settled (especially rejected) execution must not affect them.
   */
  #trackExecution(execution: PendingExecution): void {
    this.#pendingExecution = execution

    const settleListener = () => {
      if (this.#pendingExecution === execution) {
        this.#pendingExecution = undefined
      }
    }

    execution.promise.then(settleListener, settleListener)
  }

  /**
   * Abort the entire pending chain of executions: the execution
   * currently in flight, and any executions queued after it.
   */
  #abortExecutionChain(chain: ExecutionChain): void {
    chain.aborted = true

    if (chain.activeEntry.readyState !== HistoryStackEntry.DONE) {
      chain.activeEntry.abort()
    }
  }

  /**
   * Discard the reverted entries that the given applied entry follows.
   * @note This is done once the entry is applied, not when it is pushed.
   * A skipped, failed, or aborted push must leave the redo history intact.
   */
  #discardRedoEntries(entry: HistoryStackEntry): void {
    const entryIndex = this.#stack.indexOf(entry)

    if (entryIndex === -1) {
      return
    }

    while (this.#stack[entryIndex + 1]?.applied === false) {
      this.#stack.splice(entryIndex + 1, 1)
    }
  }

  #removeEntry(entry: HistoryStackEntry): void {
    const entryIndex = this.#stack.indexOf(entry)

    if (entryIndex !== -1) {
      this.#stack.splice(entryIndex, 1)
    }
  }
}

interface PendingExecution {
  command: 'apply' | 'revert'
  entry: HistoryStackEntry
  promise: Promise<boolean>
  chain: ExecutionChain
}

/**
 * State shared by all executions chained one after another.
 * Aborting it cancels the queued executions that haven't started.
 */
interface ExecutionChain {
  aborted: boolean
  activeEntry: HistoryStackEntry
}

export type HistoryStackApplyFunction = (args: {
  signal: AbortSignal
}) =>
  | Promise<HistoryStackRevertFunction | null>
  | HistoryStackRevertFunction
  | null

export type HistoryStackRevertFunction = (args: {
  signal: AbortSignal
}) => Promise<void> | void

export type HistoryStackReadyState =
  | typeof HistoryStackEntry.IDLE
  | typeof HistoryStackEntry.PENDING
  | typeof HistoryStackEntry.DONE

class HistoryStackEntry {
  static IDLE = 0 as const
  static PENDING = 1 as const
  static DONE = 2 as const

  #controller: AbortController | null
  #applyFn: HistoryStackApplyFunction
  #revertFn: HistoryStackRevertFunction | null

  /**
   * Whether the latest apply/revert was aborted and still ran to the end.
   * Such a function is treated as completed by the opposite command.
   * A function that throws when aborted has cancelled itself instead.
   */
  public aborted: boolean
  public readyState: HistoryStackReadyState
  public onReadyStateChange?: (this: HistoryStackEntry) => void
  public timestamp: number
  public skipped: boolean

  /**
   * Whether this entry's change is currently in effect.
   * Only successful (non-aborted) applies and reverts update this,
   * so it reflects what actually happened to the underlying state.
   */
  public applied: boolean

  constructor(applyFn: HistoryStackApplyFunction) {
    this.#controller = null
    this.#applyFn = applyFn
    this.#revertFn = null

    this.readyState = HistoryStackEntry.IDLE
    this.aborted = false
    this.skipped = false
    this.applied = false
    this.timestamp = 0
  }

  public async apply(): Promise<boolean> {
    // Nothing to apply unless this entry was reverted or its revert was aborted.
    if (this.applied && !this.aborted) {
      return false
    }

    if (this.#controller && this.readyState !== HistoryStackEntry.DONE) {
      this.abort()
    }

    this.aborted = false
    this.#setReadyState(HistoryStackEntry.PENDING)

    /**
     * A pending result promise whose boolean decides whether subsequent entries
     * should be chained after this one (i.e. if this entry has been aborted).
     */
    const pendingResult = Promise.withResolvers<boolean>()
    this.#controller = new AbortController()
    const controller = this.#controller

    /**
     * @note Do NOT revert the entry here. Rolling back a partially
     * applied change is the apply function's job (it receives the abort
     * signal): its own revert function doesn't exist until it settles,
     * and any `#revertFn` present now is a stale one from a previous
     * application of this entry. Running it would double-revert when
     * the interrupting command reverts this entry explicitly.
     */
    const abortListener = () => {
      pendingResult.resolve(false)
      this.#setReadyState(HistoryStackEntry.DONE)
    }

    controller.signal.addEventListener('abort', abortListener, {
      once: true,
    })

    await Promise.try(async () => {
      return this.#applyFn({ signal: controller.signal })
    })
      .then(
        (revertFn) => {
          if (!controller.signal.aborted) {
            this.#revertFn = revertFn
            return
          }

          // An aborted apply that produced no change has cancelled itself.
          if (revertFn == null) {
            this.aborted = false
          }
        },
        (error) => {
          this.#cancel(controller.signal, error)
        },
      )
      .finally(async () => {
        if (this.#revertFn == null && !controller.signal.aborted) {
          controller.signal.removeEventListener('abort', abortListener)
          pendingResult.resolve(!controller.signal.aborted)
          this.#setReadyState(HistoryStackEntry.DONE)

          this.skipped = true
          return
        }

        this.timestamp = Date.now()

        if (!controller.signal.aborted) {
          this.applied = true
        }

        /**
         * @note Remove the listener so subsequent `apply()` doesn't revert
         * the previous apply, but remove the listener because it's irrelevant.
         */
        controller.signal.removeEventListener('abort', abortListener)
        pendingResult.resolve(!controller.signal.aborted)
        this.#setReadyState(HistoryStackEntry.DONE)
      })

    return pendingResult.promise
  }

  public async revert(): Promise<boolean> {
    // Nothing to revert unless this entry was applied or its apply was aborted.
    if (!this.applied && !this.aborted) {
      return false
    }

    if (this.#controller && this.readyState !== HistoryStackEntry.DONE) {
      this.abort()
    }

    this.aborted = false
    this.#setReadyState(HistoryStackEntry.PENDING)

    return this.#revert().finally(async () => {
      this.timestamp = Date.now()
      this.#setReadyState(HistoryStackEntry.DONE)
    })
  }

  public abort(): void {
    this.aborted = true
    this.#controller?.abort()
  }

  async #revert(): Promise<boolean> {
    const revertFn = this.#revertFn

    if (!revertFn) {
      return false
    }

    const pendingResult = Promise.withResolvers<boolean>()

    /**
     * @note Keep a local reference to the controller. A concurrent
     * `apply()`/`revert()` replaces `this.#controller`, and resolving
     * from the instance field would report an aborted revert as completed.
     */
    const controller = new AbortController()
    this.#controller = controller

    await Promise.try(async () => {
      return revertFn({ signal: controller.signal })
    })
      .catch((error) => {
        this.#cancel(controller.signal, error)
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          this.applied = false
        }

        pendingResult.resolve(!controller.signal.aborted)

        if (this.#controller === controller) {
          this.#controller = null
        }
      })

    return pendingResult.promise
  }

  /**
   * Treat the function that threw after being aborted as cancelled:
   * its change never happened so there is nothing to undo or redo.
   */
  #cancel(signal: AbortSignal, error: unknown): void {
    if (!signal.aborted) {
      throw error
    }

    this.aborted = false
  }

  #setReadyState(nextReadyState: HistoryStackReadyState): void {
    if (this.readyState === nextReadyState) {
      return
    }

    this.readyState = nextReadyState
    this.onReadyStateChange?.call(this)
  }
}

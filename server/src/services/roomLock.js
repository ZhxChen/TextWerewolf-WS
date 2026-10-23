// In-process per-room serial queue. All room-mutating commands (stage/speech
// advance, restart, close, chat acceptance, admin close) must run through this
// boundary so they cannot interleave. This matches the current single-instance
// deployment; multi-instance deployments would need a distributed lock.
const queues = new Map()

export function withRoomMutation(roomId, fn) {
  const key = String(roomId)
  const previous = queues.get(key) || Promise.resolve()
  const run = previous.then(() => fn())
  // Keep the queue alive regardless of the outcome, but never swallow the
  // caller's error/handle it as an unhandled rejection here.
  const tail = run.then(
    () => undefined,
    () => undefined
  )
  queues.set(key, tail)
  tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key)
  })
  return run
}

export function getRoomQueueSize() {
  return queues.size
}

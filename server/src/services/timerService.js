import { cache, timerTurns, timers } from '../state.js'

/**
 * Stop a game timer without disturbing a newer timer that may already have
 * replaced it. `clearTime` also invalidates the cached countdown so a stale
 * "time undefined/0" callback cannot force an extra advance.
 */
export function stopGameTimer(gameId, { clearTime = true } = {}) {
  const key = String(gameId)
  const timer = timers.get(key)
  if (timer) {
    clearInterval(timer)
    timers.delete(key)
  }
  timerTurns.delete(key)
  if (clearTime) cache.set('game-time-' + key, -1)
}

/** Remove per-game runtime caches (night selections, countdown). */
export function clearGameRuntime(gameId) {
  const key = String(gameId)
  stopGameTimer(key, { clearTime: true })
  cache.del(`wolf-selections-${key}`)
  cache.del(`predictor-selection-${key}`)
  cache.del(`witch-selections-${key}`)
}

export function clearRoomChatRateLimit(roomId) {
  cache.del('room-chat-rate-limit-' + String(roomId))
}

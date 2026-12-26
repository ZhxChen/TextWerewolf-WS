import { cache, timerTurns, timers } from '../state.js'

export function stopGameTimer(gameId, { clearTime = true } = {}) {
  const key = String(gameId)
  const timer = timers.get(key)
  if (timer) {
    clearTimeout(timer)
    timers.delete(key)
  }
  timerTurns.delete(key)
  if (clearTime) cache.del('game-time-' + key)
}

/** Remove the in-memory countdown. Night choices live on the game. */
export function clearGameRuntime(gameId) {
  const key = String(gameId)
  stopGameTimer(key, { clearTime: true })
}

export function clearRoomChatRateLimit(roomId) {
  cache.del('room-chat-rate-limit-' + String(roomId))
}

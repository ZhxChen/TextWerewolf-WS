import { Game, Room } from '../models/index.js'
import { GAME_STATUS, ROOM_STATUS } from '../config/constants.js'
import { withRoomMutation } from './roomLock.js'
import { isRoomExpired } from './roomLifecycleService.js'

// REST actions and editable socket choices must see the same turn as settlement.
// Never substitute the current version for a missing client version.
export async function withTurnMutation({ roomId, gameId, stateVersion }, apply) {
  if (typeof roomId !== 'string' || typeof gameId !== 'string' || !Number.isInteger(stateVersion)) return false
  return withRoomMutation(roomId, async () => {
    const room = await Room.findById(roomId)
    if (!room || room.status !== ROOM_STATUS.GOING || isRoomExpired(room) || String(room.gameId) !== gameId) return false
    const game = await Game.findById(gameId).select('+nightChoice')
    if (!game || game.roomId !== roomId || game.status !== GAME_STATUS.GOING ||
        game.stateVersion !== stateVersion || (game.turnDeadline && game.turnDeadline <= Date.now())) return false
    await apply(game)
    return true
  })
}

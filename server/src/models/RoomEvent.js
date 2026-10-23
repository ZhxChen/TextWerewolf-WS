import mongoose from 'mongoose'

// Room-scoped announcements for owner/admin actions. They intentionally live
// outside Game so a restart or "back to ready" does not erase the history.
const roomEventSchema = new mongoose.Schema({
  roomId: { type: String, required: true, index: true },
  gameId: { type: String, default: null },
  newGameId: { type: String, default: null },
  requestId: { type: String, default: null },
  action: { type: String, required: true },
  actor: {
    username: { type: String, default: null },
    name: { type: String, default: null },
    kind: { type: String, default: null }
  },
  text: { type: String, required: true }
}, { timestamps: true, collection: 'room_events' })

roomEventSchema.index({ roomId: 1, createdAt: -1 })
roomEventSchema.index(
  { requestId: 1 },
  { unique: true, partialFilterExpression: { requestId: { $type: 'string' } } }
)

export default mongoose.model('RoomEvent', roomEventSchema)

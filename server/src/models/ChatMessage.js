import mongoose from 'mongoose'

const chatMessageSchema = new mongoose.Schema({
  roomId: { type: String, required: true },
  gameId: { type: String, required: true },
  sender: { type: String, required: true },
  senderName: { type: String },
  senderPosition: { type: Number },
  senderRole: { type: String },
  channel: { type: String, required: true }, // 'public' | 'wolf' | 'ghost'
  content: { type: String, required: true },
  // Set only for public speech-stage messages. The partial unique index below makes
  // "one accepted message per speech turn" durable, not just an in-memory check.
  speechTurnId: { type: String, default: null }
}, { timestamps: true, collection: 'chat_messages' })

chatMessageSchema.index({ roomId: 1, gameId: 1, createdAt: 1 })
chatMessageSchema.index(
  { gameId: 1, speechTurnId: 1 },
  {
    unique: true,
    partialFilterExpression: { speechTurnId: { $type: 'string' }, channel: 'public' }
  }
)

export default mongoose.model('ChatMessage', chatMessageSchema)

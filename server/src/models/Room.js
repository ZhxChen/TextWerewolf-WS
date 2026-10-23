import mongoose from 'mongoose'
import { MODE, GAME_WIN_CONDITION } from '../config/constants.js'

const DEFAULT_MODE = 'standard_9'

const roomSchema = new mongoose.Schema({
  name: { type: String, default: '狼人杀房间' },
  status: { type: Number, default: 0 },
  gameId: { type: String, default: null },
  password: { type: String, default: null },
  owner: { type: String, required: true },
  seats: { type: [String], default: [] },
  mode: { type: String, default: DEFAULT_MODE },
  count: { type: Number, default: MODE[DEFAULT_MODE].count },
  wait: { type: [String], default: [] },
  ob: { type: [String], default: [] },
  remark: { type: String },
  nightActionTime: { type: Number, default: 15 },
  speakActionTime: { type: Number, default: 60 },
  voteActionTime: { type: Number, default: 30 },
  chatRateLimit: { type: Boolean, default: true },
  // New rooms default to one-shot speech; historical rooms without the field are
  // treated as false at runtime and backfilled by the migration script.
  singleSpeech: { type: Boolean, default: true },
  winCondition: { type: Number, default: GAME_WIN_CONDITION.KILL_HALF_ROLE },
  // Absolute expiry, fixed at creation time. Never refreshed by activity.
  expiresAt: { type: Date, default: null },
  closedAt: { type: Date, default: null },
  closeReason: { type: String, default: null },
  lastActivityAt: { type: Date, default: Date.now }
}, { timestamps: true, collection: 'rooms' })

roomSchema.index({ status: 1 })
roomSchema.index({ owner: 1 })
roomSchema.index({ status: 1, expiresAt: 1 })
roomSchema.index({ status: 1, closedAt: 1 })

export default mongoose.model('Room', roomSchema)

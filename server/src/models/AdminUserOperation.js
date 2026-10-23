import mongoose from 'mongoose'

// Idempotent audit record for admin bulk user operations.
const adminUserOperationSchema = new mongoose.Schema({
  requestId: { type: String, required: true },
  actorUsername: { type: String, required: true },
  action: { type: String, required: true },
  userIds: { type: [String], default: [] },
  status: { type: String, default: 'processing' },
  requestedCount: { type: Number, default: 0 },
  uniqueCount: { type: Number, default: 0 },
  duplicateCount: { type: Number, default: 0 },
  successCount: { type: Number, default: 0 },
  skippedCount: { type: Number, default: 0 },
  failedCount: { type: Number, default: 0 },
  results: { type: Array, default: [] }
}, { timestamps: true, collection: 'admin_user_operations' })

adminUserOperationSchema.index({ requestId: 1 }, { unique: true })
adminUserOperationSchema.index({ actorUsername: 1, createdAt: -1 })

export default mongoose.model('AdminUserOperation', adminUserOperationSchema)

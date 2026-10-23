import mongoose from 'mongoose'

const userSchema = new mongoose.Schema({
  username: { type: String, unique: true, required: true },
  password: { type: String, required: true },
  name: { type: String, default: '' },
  role: { type: String, enum: ['admin', 'user'], default: 'user' },
  status: { type: Number, default: 1 },
  // Bumped on kick/disable/delete. JWTs carry the version so old tokens stay
  // invalid even after a process restart (unlike the in-memory revocation list).
  authVersion: { type: Number, default: 0 },
  remark: { type: String }
}, { timestamps: true, collection: 'users' })

export default mongoose.model('User', userSchema)

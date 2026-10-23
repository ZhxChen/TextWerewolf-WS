import mongoose from 'mongoose'

// Deleted usernames are reserved so a newly registered/imported account with the
// same username cannot inherit historical rooms, games or records.
const usernameReservationSchema = new mongoose.Schema({
  username: { type: String, required: true, unique: true },
  deletedAt: { type: Date, default: Date.now },
  deletedBy: { type: String, default: null }
}, { timestamps: true, collection: 'username_reservations' })

export default mongoose.model('UsernameReservation', usernameReservationSchema)

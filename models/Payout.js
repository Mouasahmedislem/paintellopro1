const mongoose = require('mongoose');

const payoutSchema = new mongoose.Schema({
  painter: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Painter',
    required: true,
    index: true
  },
  amount: { type: Number, required: true, min: 1 },
  method: {
    type: String,
    enum: ['ccp', 'baridimob', 'cash'],
    default: 'ccp'
  },
  account: { type: String, default: '', trim: true },
  note: { type: String, default: '', trim: true, maxlength: 300 },
  status: {
    type: String,
    enum: ['pending', 'paid', 'rejected'],
    default: 'pending',
    index: true
  },
  processedAt: Date,
  adminNote: { type: String, default: '' }
}, { timestamps: true });

module.exports = mongoose.model('Payout', payoutSchema);

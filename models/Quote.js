const mongoose = require('mongoose');

const quoteSchema = new mongoose.Schema({
  job: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'JobRequest',
    required: true,
    index: true
  },
  painter: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Painter',
    required: true,
    index: true
  },
  price: { type: Number, required: true, min: 1 },
  durationDays: { type: Number, min: 1, max: 365, default: 3 },
  message: { type: String, trim: true, maxlength: 600, default: '' },
  status: {
    type: String,
    enum: ['pending', 'accepted', 'rejected'],
    default: 'pending'
  }
}, { timestamps: true });

quoteSchema.index({ job: 1, painter: 1 }, { unique: true });

module.exports = mongoose.model('Quote', quoteSchema);

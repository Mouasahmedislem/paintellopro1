const mongoose = require('mongoose');

const jobRequestSchema = new mongoose.Schema({
  clientName: { type: String, required: true, trim: true },
  clientPhone: { type: String, required: true, trim: true },
  clientEmail: { type: String, trim: true, default: '' },
  wilaya: { type: String, required: true, index: true },
  address: { type: String, default: '' },
  serviceType: {
    type: String,
    enum: ['interior', 'exterior', 'commercial', 'residential'],
    default: 'interior'
  },
  area: { type: Number, required: true, min: 1 },
  hasPaint: { type: String, enum: ['yes', 'no', 'unsure'], default: 'unsure' },
  preferredDate: Date,
  description: { type: String, required: true, trim: true },
  matchedPainters: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Painter'
  }],
  status: {
    type: String,
    enum: ['open', 'matched', 'closed'],
    default: 'open'
  },
  // Public tracking token (/ar/job/:token) so clients can see quotes & accept one
  trackingToken: {
    type: String,
    index: true,
    unique: true,
    sparse: true
  },
  selectedQuote: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Quote',
    default: null
  },
  closedAt: Date
}, { timestamps: true });

module.exports = mongoose.model('JobRequest', jobRequestSchema);

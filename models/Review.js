const mongoose = require('mongoose');

const reviewSchema = new mongoose.Schema({
  painter: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Painter',
    required: true,
    index: true
  },
  order: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Order',
    default: null
  },
  clientName: {
    type: String,
    required: true,
    trim: true,
    maxlength: 80
  },
  rating: {
    type: Number,
    required: true,
    min: 1,
    max: 5
  },
  qualityRating: { type: Number, min: 1, max: 5, default: 5 },
  cleanlinessRating: { type: Number, min: 1, max: 5, default: 5 },
  punctualityRating: { type: Number, min: 1, max: 5, default: 5 },
  comment: {
    type: String,
    required: true,
    trim: true,
    maxlength: 1000
  },
  verified: {
    type: Boolean,
    default: true
  },
  status: {
    type: String,
    enum: ['published', 'pending', 'hidden'],
    default: 'published'
  },
  // Painter's public reply to the review
  painterReply: {
    text: { type: String, trim: true, maxlength: 600 },
    at: Date
  }
}, { timestamps: true });

// Recompute painter average rating whenever a review is saved or deleted
reviewSchema.statics.recomputePainterRating = async function(painterId) {
  const Painter = mongoose.model('Painter');
  const stats = await this.aggregate([
    { $match: { painter: new mongoose.Types.ObjectId(painterId), status: 'published' } },
    { $group: { _id: '$painter', avgRating: { $avg: '$rating' }, count: { $sum: 1 } } }
  ]);
  const avg = stats.length ? Math.round(stats[0].avgRating * 10) / 10 : 0;
  await Painter.findByIdAndUpdate(painterId, { rating: avg });
  return { avg, count: stats.length ? stats[0].count : 0 };
};

module.exports = mongoose.model('Review', reviewSchema);

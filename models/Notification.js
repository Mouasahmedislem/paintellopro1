const mongoose = require('mongoose');

const notificationSchema = new mongoose.Schema({
  recipient: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Painter',
    required: true,
    index: true
  },
  type: {
    type: String,
    enum: ['order', 'lead', 'quote', 'review', 'system', 'payout'],
    default: 'system'
  },
  title: { type: String, required: true, trim: true },
  body: { type: String, default: '', trim: true },
  link: { type: String, default: '' },
  read: { type: Boolean, default: false, index: true },
  meta: { type: mongoose.Schema.Types.Mixed }
}, { timestamps: true });

notificationSchema.index({ recipient: 1, read: 1, createdAt: -1 });

module.exports = mongoose.model('Notification', notificationSchema);

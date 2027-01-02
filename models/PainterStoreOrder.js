const mongoose = require('mongoose');

const painterStoreOrderSchema = new mongoose.Schema({
  painter: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Painter',
    required: true,
    index: true
  },
  items: [{
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'StoreProduct' },
    name: String,
    price: Number,
    image: String,
    qty: Number
  }],
  totalQty: { type: Number, default: 0 },
  totalPrice: { type: Number, default: 0 },
  shippingFee: { type: Number, default: 0 },
  totalWithShipping: { type: Number, default: 0 },
  deliveryMethod: {
    type: String,
    enum: ['delivery', 'pickup'],
    default: 'delivery'
  },
  phone: { type: String, required: true },
  wilaya: { type: String, required: true },
  address: { type: String, default: '' },
  note: { type: String, default: '', maxlength: 400 },
  paymentMethod: {
    type: String,
    enum: ['cod', 'transfer'],
    default: 'cod'
  },
  status: {
    type: String,
    enum: ['pending', 'confirmed', 'shipped', 'delivered', 'cancelled'],
    default: 'pending',
    index: true
  }
}, { timestamps: true });

module.exports = mongoose.model('PainterStoreOrder', painterStoreOrderSchema);

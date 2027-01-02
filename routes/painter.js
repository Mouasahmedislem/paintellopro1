const express = require('express');
const router = express.Router();
const Painter = require('../models/Painter');
const Order = require('../models/Order');
const wilayas = require('../utils/wilayas');
const StoreProduct = require('../models/StoreProduct'); // Make sure this is at the top
const JobRequest = require('../models/JobRequest');
const sendMetaCAPIEvent = require('../services/metaCapi');
const getCleanUserData = require('../utils/userData');
const Notification = require('../models/Notification');
const Quote = require('../models/Quote');
const Payout = require('../models/Payout');
const PainterStoreOrder = require('../models/PainterStoreOrder');
const Review = require('../models/Review');
const { notifyPainter, generateTrackingToken } = require('../utils/notifications');
const { sendTelegramMessage } = require('../helpers/telegram');
const escapeTelegram = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const STATUS_LABELS = {
  pending: 'معلقة', accepted: 'مقبولة', in_progress: 'قيد التنفيذ',
  completed: 'مكتملة', cancelled: 'ملغاة', scheduled: 'مجدولة'
};
const SERVICE_LABELS = {
  interior: 'دهان داخلي', exterior: 'دهان خارجي', commercial: 'تجاري', residential: 'سكني'
};
const STORE_STATUS_LABELS = {
  pending: 'قيد الانتظار', confirmed: 'مؤكد', shipped: 'تم الشحن',
  delivered: 'تم التوصيل', cancelled: 'ملغى'
};

// Append a status event to an order timeline (no save here)
function pushOrderEvent(order, status, by, note) {
  if (!Array.isArray(order.events)) order.events = [];
  order.events.push({ status, by, note: note || '', at: new Date() });
}

// Simple profile completeness score for the painter dashboard
function profileCompleteness(painter) {
  const checks = [
    { ok: !!(painter.profilePicture && painter.profilePicture.url), label: 'صورة شخصية' },
    { ok: !!(painter.bio && painter.bio.trim().length >= 20), label: 'نبذة تعريفية' },
    { ok: !!painter.pricePerSqm, label: 'سعر المتر' },
    { ok: Array.isArray(painter.specialization) && painter.specialization.length > 0, label: 'التخصصات' },
    { ok: !!(painter.location && painter.location.wilaya), label: 'الولاية' },
    { ok: Array.isArray(painter.portfolio) && painter.portfolio.length > 0, label: 'معرض الأعمال' },
    { ok: !!painter.businessName, label: 'اسم النشاط' }
  ];
  const done = checks.filter(c => c.ok).length;
  return {
    percent: Math.round((done / checks.length) * 100),
    missing: checks.filter(c => !c.ok).map(c => c.label)
  };
}

// Media upload wrapper that converts multer errors into Arabic flash + redirect
function safeUpload(middleware, redirectTo) {
  return (req, res, next) => {
    middleware(req, res, (err) => {
      if (err) {
        const msg = err.code === 'LIMIT_FILE_SIZE'
          ? 'حجم الصورة كبير جداً (الحد الأقصى 4 ميغابايت).'
          : 'تعذر رفع الصورة. يُسمح بملفات الصور فقط.';
        if (req.flash) req.flash('error', msg);
        return res.redirect(redirectTo(req));
      }
      next();
    });
  };
}

function generateEventId() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0, v = c == 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
}
// Authentication middleware for painters
const requirePainterAuth = (req, res, next) => {
  // Logout must stay reachable even with an expired/corrupt session,
  // otherwise painters get trapped (redirected to login instead of out).
  if (req.path === '/logout') return next();
  if (!req.session.painter) {
    req.flash('error', 'يرجى تسجيل الدخول للوصول إلى لوحة تحكم الدهان');
    return res.redirect('/auth/login-painter');
  }
  next();
};

// Apply authentication to all painter routes
router.use(requirePainterAuth);

router.get('/store-products/:id', async (req, res) => {
  try {
    const product = await StoreProduct.findById(req.params.id);
    if (!product) return res.status(404).render('error', { title: 'المنتج غير موجود', message: 'هذا المنتج غير موجود أو تمت إزالته.', error: { status: 404 } });

    // Related products (members‑only)
    const relatedProducts = await StoreProduct.find({
      isActive: true,
      stock: { $gt: 0 },
      _id: { $ne: product._id }
    })
    .sort({ createdAt: -1 })
    .limit(8)
    .lean();

    // Optional: Meta events (can be omitted if not needed)
   // ----- Meta events (unchanged) -----
    const userData = getCleanUserData(req);
    const pageViewId = generateEventId();
    const viewContentId = generateEventId();
    const addToCartId = generateEventId();

    if (userData) {
      await sendMetaCAPIEvent({
        eventName: 'PageView',
        eventId: pageViewId,
        userData,
        eventSourceUrl: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
        testEventCode: req.query.test_event_code || process.env.FB_TEST_EVENT_CODE,
      });
    }
    if (userData) {
      await sendMetaCAPIEvent({
        eventName: 'ViewContent',
        eventId: viewContentId,
        userData,
        customData: {
          content_name: product.name,
          content_ids: [product._id.toString()],
          content_type: 'product',
          value: product.price,
          currency: 'DZD',
          contents: [{
            id: product._id.toString(),
            quantity: 1,
            item_price: product.price
          }]
        },
        eventSourceUrl: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
        testEventCode: req.query.test_event_code || process.env.FB_TEST_EVENT_CODE,
      });
    }

    res.render('painter/store-product', {
      title: product.name + ' - بينتيلو برو (الأعضاء)',
      product,
      relatedProducts,
      user: req.session.user || null,
      sessionPainter: req.session.painter || null,
      whatsappPhone: process.env.WHATSAPP_PHONE || '213796530868'
    });
  } catch (error) {
    console.error('StoreProduct detail error:', error);
    if (error.name === 'CastError') {
      return res.status(400).send('معرف المنتج غير صالح');
    }
    res.status(500).send('خطأ في الخادم');
  }
});

router.get('/store-products/add-to-cart/:id', async (req, res) => {
  try {
    // Only logged‑in painters can access
    if (!req.session.painter) {
      req.flash('error', 'يرجى تسجيل الدخول كدهان للشراء من متجر الأعضاء.');
      return res.redirect('/auth/login-painter');
    }

    const productId = req.params.id;
    const rawQty = parseInt(req.query.qty, 10);
    const quantity = Number.isInteger(rawQty) && rawQty > 0 ? Math.min(rawQty, 100) : 1;
    const product = await StoreProduct.findById(productId);
    if (!product) return res.status(404).send('المنتج غير موجود');

    // Dedicated painter trade-store cart (separate from the public shop cart,
    // because it stores StoreProduct ids — mixing them broke public checkout).
    if (!req.session.painterCart) {
      req.session.painterCart = { items: {}, totalQty: 0, totalPrice: 0 };
    }
    const cart = req.session.painterCart;

    // Use member price
    const itemPrice = product.price;

    if (cart.items[productId]) {
      cart.items[productId].qty += quantity;
      cart.items[productId].price += itemPrice * quantity;
    } else {
      cart.items[productId] = {
        item: {
          _id: product._id,
          name: product.name,
          price: itemPrice,
          image: product.images?.[0] || product.image
        },
        qty: quantity,
        price: itemPrice * quantity
      };
    }

    // Recalculate totals
    cart.totalQty = 0;
    cart.totalPrice = 0;
    for (const id in cart.items) {
      cart.totalQty += cart.items[id].qty;
      cart.totalPrice += cart.items[id].price;
    }

  // 🔥 Server‑side AddToCart with the same event ID as the browser
    const eventId = req.query.eventId;
    const userData = getCleanUserData(req);
    
    if (userData && eventId) {
      await sendMetaCAPIEvent({
        eventName: 'AddToCart',
        eventId,
        userData,
        customData: {
          content_name: product.name,
          content_ids: [product._id.toString()],
          content_type: 'product',
          value: product.price * quantity,
          currency: 'DZD',
          contents: [{
            id: product._id.toString(),
            quantity,
            item_price: product.price
          }]
        },
        eventSourceUrl: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
        testEventCode: req.query.test_event_code || process.env.FB_TEST_EVENT_CODE,
      });
    }

    // Redirect to the painter trade-store cart
    req.flash('success', 'تمت إضافة المنتج إلى سلة المتجر.');
    res.redirect('/painter/store/cart');
  } catch (err) {
    console.error(err);
    res.status(500).send('خطأ في الخادم');
  }
});

// ---------- Painter trade store: cart, checkout & orders ----------
function recalcPainterCart(cart) {
  cart.totalQty = 0;
  cart.totalPrice = 0;
  for (const id in cart.items) {
    const it = cart.items[id];
    it.price = (Number(it.item?.price) || 0) * (Number(it.qty) || 0);
    cart.totalQty += Number(it.qty) || 0;
    cart.totalPrice += it.price;
  }
  return cart;
}

router.get('/store/cart', async (req, res) => {
  try {
    const cart = req.session.painterCart || { items: {}, totalQty: 0, totalPrice: 0 };
    recalcPainterCart(cart);
    const items = Object.values(cart.items || {}).map(it => ({
      id: String(it.item._id),
      name: it.item.name,
      image: (Array.isArray(it.item.images) && it.item.images[0]) || it.item.image || '',
      unitPrice: Number(it.item.price) || 0,
      qty: Number(it.qty) || 0,
      lineTotal: (Number(it.item.price) || 0) * (Number(it.qty) || 0)
    }));
    const painter = await Painter.findById(req.session.painter._id).select('name phone location');
    res.render('painter/store/cart', {
      title: 'سلة متجر الدهانين - بينتيلو برو',
      items,
      totalQty: cart.totalQty || 0,
      totalPrice: cart.totalPrice || 0,
      painter: req.session.painter,
      painterDoc: painter,
      wilayas,
      cartCount: items.length,
    });
  } catch (error) {
    console.error('Painter cart error:', error);
    req.flash('error', 'تعذر تحميل السلة');
    res.redirect('/painter/store');
  }
});

router.post('/store/cart/update', (req, res) => {
  try {
    const cart = req.session.painterCart || { items: {}, totalQty: 0, totalPrice: 0 };
    const qtys = req.body.qtys || {};
    for (const id in cart.items) {
      if (Object.prototype.hasOwnProperty.call(qtys, id)) {
        const q = parseInt(qtys[id], 10);
        if (!Number.isFinite(q) || q <= 0) delete cart.items[id];
        else cart.items[id].qty = Math.min(q, 100);
      }
    }
    recalcPainterCart(cart);
    req.session.painterCart = cart;
    return res.redirect('/painter/store/cart');
  } catch (error) {
    console.error('Painter cart update error:', error);
    req.flash('error', 'تعذر تحديث السلة');
    return res.redirect('/painter/store/cart');
  }
});

router.post('/store/cart/remove', (req, res) => {
  const cart = req.session.painterCart || { items: {}, totalQty: 0, totalPrice: 0 };
  if (req.body.id && cart.items[req.body.id]) delete cart.items[req.body.id];
  recalcPainterCart(cart);
  req.session.painterCart = cart;
  req.flash('success', 'تمت إزالة المنتج من السلة.');
  res.redirect('/painter/store/cart');
});

router.post('/store/checkout', async (req, res) => {
  try {
    const cart = req.session.painterCart;
    if (!cart || !cart.items || Object.keys(cart.items).length === 0) {
      req.flash('error', 'سلة المتجر فارغة.');
      return res.redirect('/painter/store');
    }
    const { phone, wilaya, address, deliveryMethod, note, paymentMethod } = req.body;
    if (!phone || !wilaya || !['delivery', 'pickup'].includes(deliveryMethod)) {
      req.flash('error', 'يرجى إدخال الهاتف والولاية وطريقة الاستلام.');
      return res.redirect('/painter/store/cart');
    }
    if (deliveryMethod === 'delivery' && !address) {
      req.flash('error', 'يرجى إدخال عنوان التوصيل.');
      return res.redirect('/painter/store/cart');
    }

    // Validate stock + build snapshot
    const items = [];
    let totalQty = 0;
    let totalPrice = 0;
    for (const id in cart.items) {
      const qty = Math.max(1, parseInt(cart.items[id].qty, 10) || 1);
      let product = null;
      try { product = await StoreProduct.findById(id); } catch (e) { product = null; }
      if (!product || !product.isActive) {
        req.flash('error', 'أحد المنتجات في السلة لم يعد متاحاً. يرجى تحديث السلة.');
        return res.redirect('/painter/store/cart');
      }
      if ((Number(product.stock) || 0) < qty) {
        req.flash('error', `الكمية المتوفرة من «${product.name}» هي ${Number(product.stock) || 0} فقط.`);
        return res.redirect('/painter/store/cart');
      }
      const price = Number(product.price) || 0;
      items.push({
        product: product._id,
        name: product.name,
        price,
        image: product.images?.[0] || product.image || '',
        qty
      });
      totalQty += qty;
      totalPrice += price * qty;
    }

    const shippingFee = deliveryMethod === 'pickup' ? 0 : 600;
    const order = await PainterStoreOrder.create({
      painter: req.session.painter._id,
      items,
      totalQty,
      totalPrice,
      shippingFee,
      totalWithShipping: totalPrice + shippingFee,
      deliveryMethod,
      phone,
      wilaya,
      address: deliveryMethod === 'delivery' ? address : '',
      note: note || '',
      paymentMethod: paymentMethod === 'transfer' ? 'transfer' : 'cod'
    });

    // Decrement stock
    for (const it of items) {
      await StoreProduct.updateOne({ _id: it.product, stock: { $gte: it.qty } }, { $inc: { stock: -it.qty } });
    }

    req.session.painterCart = null;

    // Admin alert (speed-to-lead)
    sendTelegramMessage(
      `🏪 <b>طلب متجر دهانين جديد</b>\n` +
      `👤 ${escapeTelegram(req.session.painter.name)} — ${escapeTelegram(phone)}\n` +
      `📍 ${escapeTelegram(wilaya)} · ${escapeTelegram(deliveryMethod === 'pickup' ? 'استلام من الفرع' : 'توصيل')}\n` +
      `📦 ${totalQty} منتج · المجموع ${totalPrice + shippingFee} دج`
    ).catch(() => {});

    await notifyPainter(req.session.painter._id, {
      type: 'order',
      title: 'تم تسجيل طلب متجر الدهانين',
      body: `طلبك رقم ${String(order._id).slice(-6)} بمجموع ${totalPrice + shippingFee} دج قيد المعالجة.`,
      link: `/painter/store/orders/${order._id}`
    });

    req.flash('success', 'تم تأكيد طلبك من متجر الدهانين بنجاح!');
    res.redirect('/painter/store/orders');
  } catch (error) {
    console.error('Painter store checkout error:', error);
    req.flash('error', 'تعذر إتمام الطلب. يرجى المحاولة مرة أخرى.');
    res.redirect('/painter/store/cart');
  }
});

router.get('/store/orders', async (req, res) => {
  try {
    const orders = await PainterStoreOrder.find({ painter: req.session.painter._id }).sort({ createdAt: -1 }).lean();
    res.render('painter/store/orders', {
      title: 'طلبات متجر الدهانين - بينتيلو برو',
      orders,
      painter: req.session.painter,
      statusLabels: STORE_STATUS_LABELS
    });
  } catch (error) {
    console.error('Painter store orders error:', error);
    req.flash('error', 'تعذر تحميل طلبات المتجر');
    res.redirect('/painter/store');
  }
});

router.get('/store/orders/:id', async (req, res) => {
  try {
    const order = await PainterStoreOrder.findOne({ _id: req.params.id, painter: req.session.painter._id }).lean();
    if (!order) {
      req.flash('error', 'الطلب غير موجود');
      return res.redirect('/painter/store/orders');
    }
    res.render('painter/store/order-detail', {
      title: `طلب متجر #${String(order._id).slice(-6)} - بينتيلو برو`,
      order,
      painter: req.session.painter,
      statusLabels: STORE_STATUS_LABELS
    });
  } catch (error) {
    console.error('Painter store order detail error:', error);
    req.flash('error', 'تعذر تحميل الطلب');
    res.redirect('/painter/store/orders');
  }
});


// Updated dashboard route with real-time commission calculatio

// Wallet summary: net earnings from completed orders minus withdrawals
async function getWallet(painterId) {
  const [completedOrders, activeOrders, payouts] = await Promise.all([
    Order.find({ painter: painterId, status: 'completed' }).select('totalAmount budget commission').lean(),
    Order.find({ painter: painterId, status: { $in: ['accepted', 'in_progress', 'scheduled'] } }).select('totalAmount budget commission').lean(),
    Payout.find({ painter: painterId }).sort({ createdAt: -1 }).lean()
  ]);
  const net = (o) => {
    const amount = Number(o.totalAmount || o.budget || 0);
    const commission = Number(o.commission || Math.round(amount * 0.10));
    return Math.max(0, amount - commission);
  };
  const completedNet = completedOrders.reduce((s, o) => s + net(o), 0);
  const pendingNet = activeOrders.reduce((s, o) => s + net(o), 0);
  const pendingPayouts = payouts.filter(p => p.status === 'pending').reduce((s, p) => s + (Number(p.amount) || 0), 0);
  const paidOut = payouts.filter(p => p.status === 'paid').reduce((s, p) => s + (Number(p.amount) || 0), 0);
  const available = Math.max(0, completedNet - pendingPayouts - paidOut);
  return { completedNet, pendingNet, pendingPayouts, paidOut, available, payouts };
}

router.get('/dashboard', async (req, res) => {
  try {
    const painter = await Painter.findById(req.session.painter._id);

    // Update session with fresh painter data
    req.session.painter = {
      _id: painter._id,
      name: painter.name,
      email: painter.email,
      phone: painter.phone,
      role: 'painter',
      profilePicture: painter.profilePicture
    };

    // Get recent orders for this painter
    const recentOrders = await Order.find({ 
      painter: req.session.painter._id 
    })
    .sort({ createdAt: -1 })
    .limit(5)
    .populate('client', 'name email phone');

    // Calculate ONLY ACCEPTED/COMPLETED orders for financial stats
    const financialOrders = await Order.find({
      painter: req.session.painter._id,
      status: { $in: ['accepted', 'in_progress', 'completed'] }
    });

    const totalEarnings = financialOrders.reduce((total, order) => {
      const orderAmount = order.totalAmount || order.budget || 0;
      const commission = order.commission || Math.round(orderAmount * 0.10);
      return total + (orderAmount - commission);
    }, 0);

    const totalCommission = financialOrders.reduce((total, order) => {
      const orderAmount = order.totalAmount || order.budget || 0;
      return total + (order.commission || Math.round(orderAmount * 0.10));
    }, 0);

    const totalRevenue = financialOrders.reduce((total, order) => {
      return total + (order.totalAmount || order.budget || 0);
    }, 0);

    const pendingJobs = await Order.countDocuments({ 
      painter: req.session.painter._id,
      status: 'pending'
    });

    const acceptedJobs = await Order.countDocuments({
      painter: req.session.painter._id,
      status: 'accepted'
    });

    const inProgressJobs = await Order.countDocuments({
      painter: req.session.painter._id,
      status: 'in_progress'
    });

    const completedJobs = await Order.countDocuments({ 
      painter: req.session.painter._id,
      status: 'completed'
    });

    const totalJobs = await Order.countDocuments({ 
      painter: req.session.painter._id 
    });

    const activeJobs = pendingJobs + acceptedJobs + inProgressJobs;

    const stats = {
      totalJobs,
      completedJobs,
      pendingJobs,
      acceptedJobs,
      inProgressJobs,
      activeJobs,
      totalEarnings,
      totalCommission,
      totalRevenue,
      completionRate: totalJobs > 0 ? Math.round((completedJobs / totalJobs) * 100) : 0
    };

    // --- Members-only store products ---
    let storeProducts = [];
    try {
      storeProducts = await StoreProduct.find({ 
        isActive: true,
        stock: { $gt: 0 }
      })
      .sort({ createdAt: -1 })
      .limit(8)
      .lean();
    } catch (productError) {
      console.error('Error fetching member store products:', productError);
    }

    // --- Matched Job Leads (3-Quote reverse marketplace) ---
    let jobLeads = [];
    try {
      const leadOr = [{ matchedPainters: painter._id }];
      if (painter.location?.wilaya) {
        leadOr.push({ wilaya: painter.location.wilaya, status: { $in: ['open', 'matched'] } });
      }
      jobLeads = await JobRequest.find({ $or: leadOr })
        .sort({ createdAt: -1 })
        .limit(5)
        .lean();
    } catch (leadErr) {
      console.error('Error fetching job leads:', leadErr);
    }

    // --- Wallet summary + notifications + quotes on leads ---
    let wallet = { completedNet: 0, pendingNet: 0, pendingPayouts: 0, paidOut: 0, available: 0, payouts: [] };
    try { wallet = await getWallet(painter._id); } catch (e) { console.error('wallet error:', e.message); }
    const unreadCount = await Notification.countDocuments({ recipient: painter._id, read: false }).catch(() => 0);
    let myQuotes = {};
    try {
      const leadIds = jobLeads.map(l => l._id);
      if (leadIds.length) {
        const quotes = await Quote.find({ painter: painter._id, job: { $in: leadIds } }).lean();
        quotes.forEach(q => { myQuotes[String(q.job)] = q; });
      }
    } catch (e) { console.error('quotes error:', e.message); }

    // --- Meta Events ---
    // Retrieve and clear the pending Lead event ID (set during login)
    const leadEventId = req.session.pendingLeadEvent || null;
    delete req.session.pendingLeadEvent;

    // Generate a fresh PageView event ID for the dashboard
    const pageViewId = generateEventId();

    res.render('painter/dashboard', {
      title: 'لوحة تحكم الدهان - بينتيلو برو',
      painter: painter,
      recentJobs: recentOrders,
      jobLeads: jobLeads,
      myQuotes: myQuotes,
      stats: stats,
      wallet: wallet,
      unreadCount: unreadCount,
      completeness: profileCompleteness(painter),
      storeProducts: storeProducts,
      shareBaseUrl: process.env.APP_URL || `${req.protocol}://${req.get('host')}`,
      // Meta event IDs – will be used in the view for pixel tracking
      metaEventIdPageView: pageViewId,
      metaEventIdLead: leadEventId
    });
  } catch (error) {
    console.error('Dashboard error:', error);
    req.flash('error', 'تعذر تحميل لوحة التحكم');
    res.redirect('/painter/dashboard');
  }
});

// Helper function to calculate total earnings after commission
async function calculateTotalEarnings(painterId) {
  const completedOrders = await Order.find({
    painter: painterId,
    status: 'completed'
  });

  return completedOrders.reduce((total, order) => {
    const orderAmount = order.totalAmount || 0;
    const commission = order.commission || 0;
    const painterEarnings = orderAmount - commission;
    return total + painterEarnings;
  }, 0);
}

// Helper function to calculate total commission
async function calculateTotalCommission(painterId) {
  const completedOrders = await Order.find({
    painter: painterId,
    status: 'completed'
  });

  return completedOrders.reduce((total, order) => {
    return total + (order.commission || 0);
  }, 0);
}
// Painter Profile
router.get('/profile', async (req, res) => {
  try {
    const painter = await Painter.findById(req.session.painter._id);
    
    res.render('painter/profile', {
      title: 'الملف الشخصي - بينتيلو برو',
      painter: painter,
      wilayas: wilayas,
    });
  } catch (error) {
    console.error('Profile error:', error);
    req.flash('error', 'تعذر تحميل الملف الشخصي');
    res.redirect('/painter/dashboard');
  }
});

// In your painter.js route - CORRECTED VERSION
const { uploadProfilePicture, uploadPortfolio, uploadCompletionPhotos, uploadedFileUrl, deleteFromCloudinary, getCloudinaryStatus } = require('../utils/cloudinary');

// Update Painter Profile with Profile Picture
// In your painter.js route - UPDATED VERSION
router.post('/profile', uploadProfilePicture.single('profilePicture'), async (req, res) => {
  const cloudinaryStatus = getCloudinaryStatus();
  const isCloudinaryConfigured = cloudinaryStatus.configured;
  try {
    console.log('🔍 Profile update request received');
    
    console.log('   File uploaded:', !!req.file);
    console.log('   Cloudinary configured:', isCloudinaryConfigured);

    const { name, phone, experience, pricePerSqm, specialization, wilaya, address, bio, availability, businessName, teamSize } = req.body;
    
    const updateData = {
      name,
      phone,
      experience: parseInt(experience),
      pricePerSqm: parseInt(pricePerSqm),
      specialization: Array.isArray(specialization) ? specialization : [specialization],
      'location.wilaya': wilaya,
      'location.address': address,
      bio,
      availability,
      businessName,
      teamSize: parseInt(teamSize)
    };

    // Handle profile picture upload
    if (req.file && isCloudinaryConfigured) {
      console.log('🔄 Processing profile picture upload...');
      console.log('   Uploaded file details:', {
        filename: req.file.filename,
        path: req.file.path,
        size: req.file.size
      });
      // ✅ Add file size validation (1MB max)
  if (req.file.size > 1 * 1024 * 1024) {
    console.warn('❌ Uploaded image too large:', req.file.size);
    try {
      await deleteFromCloudinary(req.file.filename);
    } catch (err) {
      console.error('⚠️ Error cleaning up large file from Cloudinary:', err);
    }
    req.flash('error', 'الصورة كبيرة جداً. يرجى رفع ملف بحجم أقل من 1 ميغابايت.');
    return res.redirect('/painter/profile');
  }
      // Delete old profile picture if exists
      const currentPainter = await Painter.findById(req.session.painter._id);
      if (currentPainter.profilePicture && currentPainter.profilePicture.publicId) {
        try {
          await deleteFromCloudinary(currentPainter.profilePicture.publicId);
          console.log('✅ Old profile picture deleted from Cloudinary');
        } catch (deleteError) {
          console.error('❌ Error deleting old profile picture:', deleteError);
        }
      }

      // Add new profile picture data - FIXED: Use proper Cloudinary response
      updateData.profilePicture = {
        publicId: req.file.filename, // This should be the Cloudinary public_id
        url: req.file.path, // This should be the Cloudinary URL
        uploadedAt: new Date()
      };
      
      console.log('✅ New profile picture data:', updateData.profilePicture);
    }

    const updatedPainter = await Painter.findByIdAndUpdate(
      req.session.painter._id,
      updateData,
      { new: true, runValidators: true }
    );

    // CRITICAL: Update session with ALL painter data, not just name
    req.session.painter = {
      _id: updatedPainter._id,
      name: updatedPainter.name,
      email: updatedPainter.email,
      phone: updatedPainter.phone,
      role: 'painter',
      profilePicture: updatedPainter.profilePicture // Add profile picture to session
    };

    console.log('✅ Profile updated successfully');
    console.log('   Profile picture in DB:', updatedPainter.profilePicture);
    
    req.flash('success', 'تم تحديث الملف الشخصي بنجاح');
    res.redirect('/painter/profile');
    
  } catch (error) {
    console.error('❌ Profile update error:', error);
    
    // Delete uploaded file if there was an error
    if (req.file && req.file.filename && isCloudinaryConfigured) {
      try {
        await deleteFromCloudinary(req.file.filename);
        console.log('✅ Uploaded file deleted due to error');
      } catch (deleteError) {
        console.error('❌ Error deleting uploaded file:', deleteError);
      }
    }
    
    req.flash('error', 'تعذر تحديث الملف الشخصي: ' + error.message);
    res.redirect('/painter/profile');
  }
});

// Painter Portfolio Management - READ ONLY
router.get('/portfolio', async (req, res) => {
    try {
        const painter = await Painter.findById(req.session.painter._id);
        
        res.render('painter/portfolio', {
            title: 'معرض الأعمال - بينتيلو برو',
            painter: painter,
        });
    } catch (error) {
        console.error('Portfolio error:', error);
        req.flash('error', 'تعذر تحميل معرض الأعمال');
        res.redirect('/painter/dashboard');
    }
});

// Remove the POST route for portfolio addition since painters can't add directly
// You'll manage portfolio additions through admin routes or direct MongoDB updates
// Painter Orders/Jobs
router.get('/orders', async (req, res) => {
  try {
    const { status = 'all', page = 1 } = req.query;
    const limit = 10;
    const skip = (page - 1) * limit;

    // Build query
    let query = { painter: req.session.painter._id };
    if (status !== 'all') {
      query.status = status;
    }

    const orders = await Order.find(query)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate('client', 'name email phone');

    const totalOrders = await Order.countDocuments(query);
    const totalPages = Math.ceil(totalOrders / limit);

    res.render('painter/orders', {
      title: 'طلبات العمل - بينتيلو برو',
      orders: orders,
      status: status,
      currentPage: parseInt(page),
      totalPages: totalPages,
      painter: req.session.painter
    });
  } catch (error) {
    console.error('Orders error:', error);
    req.flash('error', 'تعذر تحميل الطلبات');
    res.redirect('/painter/dashboard');
  }
});

// Update Order Status (accepts JSON fetch + classic form POST)
const updateOrderStatusHandler = async (req, res) => {
  const wantsJson = req.is('application/json') || (req.headers.accept || '').includes('application/json');
  const statusLabels = { pending: 'معلقة', accepted: 'مقبولة', in_progress: 'قيد التنفيذ', completed: 'مكتملة', cancelled: 'ملغاة', scheduled: 'مجدولة' };
  try {
    const { status } = req.body;
    const allowed = ['pending', 'accepted', 'in_progress', 'completed', 'cancelled', 'scheduled'];
    if (!allowed.includes(status)) {
      if (wantsJson) return res.status(400).json({ success: false, message: 'حالة الطلب غير صالحة' });
      req.flash('error', 'حالة الطلب غير صالحة');
      return res.redirect('/painter/orders');
    }
    const order = await Order.findById(req.params.id);

    if (!order || order.painter.toString() !== req.session.painter._id.toString()) {
      if (wantsJson) return res.status(404).json({ success: false, message: 'الطلب غير موجود' });
      req.flash('error', 'الطلب غير موجود');
      return res.redirect('/painter/orders');
    }

    const previous = order.status;
    order.status = status;
    order.updatedAt = new Date();
    if (status === 'completed') order.completedAt = new Date();
    if (req.body.reason) order.cancelReason = String(req.body.reason).slice(0, 300);
    pushOrderEvent(order, status, 'painter', `تم تغيير الحالة من «${statusLabels[previous] || previous}» إلى «${statusLabels[status] || status}»`);
    await order.save();

    if (wantsJson) return res.json({ success: true, status, label: statusLabels[status] || status });
    req.flash('success', `تم تحديث حالة الطلب إلى: ${statusLabels[status] || status}`);
    res.redirect('/painter/orders');
  } catch (error) {
    console.error('Status update error:', error);
    if (wantsJson) return res.status(500).json({ success: false, message: 'تعذر تحديث حالة الطلب' });
    req.flash('error', 'تعذر تحديث حالة الطلب');
    res.redirect('/painter/orders');
  }
};
router.post('/orders/:id/status', updateOrderStatusHandler);
router.put('/orders/:id/status', updateOrderStatusHandler);

// Add Portfolio Item (image URL pasted by painter/admin)
// NOTE: the schema stores images as [{ publicId, url }] — a bare
// `flickrUrl` field was silently stripped by Mongoose, so added photos
// never appeared in the public profile/lightbox. Store it as images[0].url.
router.post('/portfolio',
  safeUpload(uploadPortfolio.array('images', 6), () => '/painter/portfolio'),
  async (req, res) => {
  try {
    const { flickrUrl, imageUrl, description, title, category, projectSize, clientType } = req.body;

    // Collect uploaded files (Cloudinary URL or local /uploads path) + pasted URLs (one per line)
    const urls = [];
    (req.files || []).forEach(f => {
      const u = uploadedFileUrl(f, 'portfolio');
      if (u) urls.push(u);
    });
    const pasted = [imageUrl, flickrUrl].filter(Boolean).join('\n').split(/[\n,]+/).map(s => s.trim()).filter(Boolean);
    // Only accept http(s) pasted URLs
    pasted.forEach(u => { if (/^https?:\/\//i.test(u)) urls.push(u); });

    if (urls.length === 0) {
      req.flash('error', 'يرجى اختيار صورة واحدة على الأقل أو إدخال رابط صورة صالح.');
      return res.redirect('/painter/portfolio');
    }

    const allowedCats = ['interior', 'exterior', 'commercial', 'residential'];
    const portfolioItem = {
      title: String(title || '').trim().slice(0, 120),
      description: String(description || '').trim().slice(0, 500),
      category: allowedCats.includes(category) ? category : 'interior',
      projectSize: String(projectSize || '').trim().slice(0, 60),
      clientType: String(clientType || '').trim().slice(0, 60),
      uploadedByAdmin: false,
      uploadedAt: new Date(),
      images: urls.map(url => ({ url, uploadedAt: new Date() }))
    };

    await Painter.findByIdAndUpdate(
      req.session.painter._id,
      { $push: { portfolio: portfolioItem } },
      { new: true }
    );

    req.flash('success', 'تمت إضافة العمل إلى المعرض بنجاح');
    res.redirect('/painter/portfolio');
  } catch (error) {
    console.error('Portfolio add error:', error);
    req.flash('error', 'تعذر إضافة صورة المعرض');
    res.redirect('/painter/portfolio');
  }
});

// Remove Portfolio Item
router.post('/portfolio/remove', async (req, res) => {
  try {
    const { portfolioIndex } = req.body;
    
    const painter = await Painter.findById(req.session.painter._id);
    if (painter && painter.portfolio[portfolioIndex]) {
      painter.portfolio.splice(portfolioIndex, 1);
      await painter.save();
    }

    req.flash('success', 'تمت إزالة صورة المعرض');
    res.redirect('/painter/portfolio');
  } catch (error) {
    console.error('Portfolio remove error:', error);
    req.flash('error', 'تعذر إزالة صورة المعرض');
    res.redirect('/painter/portfolio');
  }
});

// Painter Store (trade pricing: member price vs public price)
router.get('/store', async (req, res) => {
  try {
    const filter = { isActive: true };
    if (req.query.category && req.query.category !== 'all') filter.category = req.query.category;
    const products = await StoreProduct.find(filter).sort({ createdAt: -1 }).lean();
    const cartCount = req.session.cart ? Object.keys(req.session.cart.items || {}).length : 0;

    res.render('painter/store/products', {
      title: 'متجر الدهانين - بينتيلو برو',
      products,
      category: req.query.category || 'all',
      cartCount,
      painter: req.session.painter,
      sessionPainter: req.session.painter,
      user: req.session.user || null
    });
  } catch (error) {
    console.error('Store error:', error);
    req.flash('error', 'تعذر تحميل المتجر');
    res.redirect('/painter/dashboard');
  }
});

// Painter Logout
router.get('/logout', (req, res) => {
  const finish = () => {
    res.clearCookie('connect.sid', { path: '/' });
    res.redirect('/ar');
  };
  if (!req.session) return finish();
  req.session.destroy((err) => {
    if (err) console.error('Logout destroy error (continuing):', err.message);
    finish();
  });
});
// Painter Availability Management
router.get('/availability', async (req, res) => {
  try {
    const painter = await Painter.findById(req.session.painter._id);
    
    // Get current and upcoming jobs for context
    const currentJobs = await Order.find({
      painter: req.session.painter._id,
      status: { $in: ['accepted', 'in_progress'] }
    }).sort({ createdAt: -1 });

    const upcomingJobs = await Order.find({
      painter: req.session.painter._id,
      status: 'scheduled',
      scheduledDate: { $gte: new Date() }
    }).sort({ scheduledDate: 1 });

    res.render('painter/availability', {
      title: 'إدارة التوفر - بينتيلو برو',
      painter: painter,
      currentJobs: currentJobs,
      upcomingJobs: upcomingJobs,
    });
  } catch (error) {
    console.error('Availability page error:', error);
    req.flash('error', 'تعذر تحميل صفحة التوفر');
    res.redirect('/painter/dashboard');
  }
});

// Update Availability Status
router.post('/availability/status', async (req, res) => {
  try {
    const { status, reason, availableFrom } = req.body;
    
    const updateData = {
      availability: status
    };

    // Add availability notes if provided
    if (reason) {
      updateData.availabilityNotes = reason;
    }

    // Set available from date if provided
    if (availableFrom && status === 'unavailable') {
      updateData.availableFrom = new Date(availableFrom);
    } else {
      updateData.availableFrom = null;
    }

    const updatedPainter = await Painter.findByIdAndUpdate(
      req.session.painter._id,
      updateData,
      { new: true }
    );

    console.log(`✅ Availability updated to: ${status} for ${updatedPainter.name}`);
    
    req.flash('success', `تم تحديث حالة توفرك إلى: ${({ available: 'متاح', busy: 'مشغول', unavailable: 'غير متاح' })[status] || status}`);
    res.redirect('/painter/availability');
    
  } catch (error) {
    console.error('Availability update error:', error);
    req.flash('error', 'تعذر تحديث حالة التوفر');
    res.redirect('/painter/availability');
  }
});

// Set Custom Availability Schedule
router.post('/availability/schedule', async (req, res) => {
  try {
    const { scheduleType, workingDays, workingHours, maxJobsPerWeek } = req.body;
    
    const availabilitySchedule = {
      scheduleType: scheduleType || 'flexible',
      workingDays: Array.isArray(workingDays) ? workingDays : [workingDays],
      workingHours: workingHours || '9:00-17:00',
      maxJobsPerWeek: parseInt(maxJobsPerWeek) || 3,
      updatedAt: new Date()
    };

    await Painter.findByIdAndUpdate(
      req.session.painter._id,
      { availabilitySchedule: availabilitySchedule },
      { new: true }
    );

    console.log(`✅ Availability schedule updated for painter: ${req.session.painter._id}`);
    
    req.flash('success', 'تم تحديث جدول التوفر الخاص بك');
    res.redirect('/painter/availability');
    
  } catch (error) {
    console.error('Availability schedule error:', error);
    req.flash('error', 'تعذر تحديث جدول التوفر');
    res.redirect('/painter/availability');
  }
});

// Add Busy Period
router.post('/availability/busy-period', async (req, res) => {
  try {
    const { startDate, endDate, reason } = req.body;
    
    const busyPeriod = {
      startDate: new Date(startDate),
      endDate: new Date(endDate),
      reason: reason || 'Busy period',
      createdAt: new Date()
    };

    await Painter.findByIdAndUpdate(
      req.session.painter._id,
      { 
        $push: { busyPeriods: busyPeriod },
        availability: 'busy' // Automatically set to busy during this period
      },
      { new: true }
    );

    console.log(`✅ Busy period added: ${startDate} to ${endDate}`);
    
    req.flash('success', 'تمت إضافة فترة الانشغال بنجاح');
    res.redirect('/painter/availability');
    
  } catch (error) {
    console.error('Busy period error:', error);
    req.flash('error', 'تعذر إضافة فترة الانشغال');
    res.redirect('/painter/availability');
  }
});

// Remove Busy Period
router.post('/availability/busy-period/remove', async (req, res) => {
  try {
    const { periodId } = req.body;
    
    await Painter.findByIdAndUpdate(
      req.session.painter._id,
      { 
        $pull: { busyPeriods: { _id: periodId } }
      },
      { new: true }
    );

    console.log(`✅ Busy period removed: ${periodId}`);
    
    req.flash('success', 'تمت إزالة فترة الانشغال بنجاح');
    res.redirect('/painter/availability');
    
  } catch (error) {
    console.error('Remove busy period error:', error);
    req.flash('error', 'تعذر إزالة فترة الانشغال');
    res.redirect('/painter/availability');
  }
});
// Order Acceptance Route - FIXED
// Order Acceptance Route - WITH IMMEDIATE COMMISSION CALCULATION
router.post('/orders/:id/accept', async (req, res) => {
  try {
    const orderId = req.params.id;
    const painterId = req.session.painter._id;

    console.log('🎯 Accepting order:', orderId, 'for painter:', painterId);

    // Find the order and verify it belongs to this painter
    const order = await Order.findOne({
      _id: orderId,
      painter: painterId,
      status: 'pending'
    });

    if (!order) {
      console.log('❌ Order not found or not pending');
      req.flash('error', 'الطلب غير موجود أو تمت معالجته مسبقاً');
      return res.redirect('/painter/dashboard');
    }

    // Calculate commission (10%) if not already calculated
    if (!order.commission && order.totalAmount) {
      order.commission = Math.round(order.totalAmount * 0.10);
    } else if (!order.commission && order.budget) {
      // If no totalAmount, use budget to calculate commission
      order.commission = Math.round(order.budget * 0.10);
      order.totalAmount = order.budget; // Set totalAmount equal to budget
    }

    // Update order status to accepted
    order.status = 'accepted';
    order.respondedAt = new Date();
    order.acceptedAt = new Date();
    if (!order.trackingToken) order.trackingToken = generateTrackingToken();
    pushOrderEvent(order, 'accepted', 'painter', 'تم قبول الطلب من قبل الدهان');

    await order.save();

    console.log('✅ Order accepted with commission:', {
      orderId: orderId,
      totalAmount: order.totalAmount,
      commission: order.commission,
      painterEarnings: order.totalAmount - order.commission
    });

    req.flash('success', `تم قبول الطلب! العمولة: ${order.commission} دج، أرباحك: ${order.totalAmount - order.commission} دج`);
    res.redirect('/painter/dashboard');

  } catch (error) {
    console.error('❌ Order acceptance error:', error);
    req.flash('error', 'تعذر قبول الطلب: ' + error.message);
    res.redirect('/painter/dashboard');
  }
});

// Order Decline Route - NO CALCULATION
router.post('/orders/:id/decline', async (req, res) => {
  try {
    const orderId = req.params.id;
    const painterId = req.session.painter._id;

    const order = await Order.findOne({
      _id: orderId,
      painter: painterId,
      status: 'pending'
    });

    if (!order) {
      req.flash('error', 'الطلب غير موجود أو تمت معالجته مسبقاً');
      return res.redirect('/painter/dashboard');
    }

    // Simply decline without any financial calculation
    order.status = 'cancelled';
    order.respondedAt = new Date();
    order.cancelledAt = new Date();
    order.cancellationReason = 'declined_by_painter';
    order.cancelReason = 'اعتذر الدهان عن الطلب';
    pushOrderEvent(order, 'cancelled', 'painter', 'اعتذر الدهان عن قبول الطلب');

    await order.save();

    req.flash('info', 'تم رفض الطلب بنجاح. لا يوجد أثر مالي.');
    res.redirect('/painter/dashboard');

  } catch (error) {
    console.error('Order decline error:', error);
    req.flash('error', 'تعذر رفض الطلب');
    res.redirect('/painter/dashboard');
  }
});
// ==================== NOTIFICATIONS ====================
router.get('/notifications', async (req, res) => {
  try {
    const notifications = await Notification.find({ recipient: req.session.painter._id })
      .sort({ createdAt: -1 }).limit(60).lean();
    const unreadCount = notifications.filter(n => !n.read).length;
    // Mark as read when the list is opened
    await Notification.updateMany({ recipient: req.session.painter._id, read: false }, { $set: { read: true } });
    res.render('painter/notifications', {
      title: 'الإشعارات - بينتيلو برو',
      notifications,
      unreadCount,
      painter: req.session.painter
    });
  } catch (error) {
    console.error('Notifications error:', error);
    req.flash('error', 'تعذر تحميل الإشعارات');
    res.redirect('/painter/dashboard');
  }
});

router.post('/notifications/read-all', async (req, res) => {
  try {
    await Notification.updateMany({ recipient: req.session.painter._id, read: false }, { $set: { read: true } });
  } catch (e) { /* ignore */ }
  res.redirect('/painter/notifications');
});

// ==================== ORDER DETAIL + PROOF PHOTOS ====================
router.get('/orders/:id', async (req, res) => {
  try {
    if (!/^[a-fA-F0-9]{24}$/.test(req.params.id)) {
      req.flash('error', 'الطلب غير موجود');
      return res.redirect('/painter/orders');
    }
    const order = await Order.findOne({ _id: req.params.id, painter: req.session.painter._id })
      .populate('client', 'name email phone');
    if (!order) {
      req.flash('error', 'الطلب غير موجود');
      return res.redirect('/painter/orders');
    }
    res.render('painter/order-detail', {
      title: `تفاصيل الطلب #${String(order._id).slice(-6)} - بينتيلو برو`,
      order,
      painter: req.session.painter,
      serviceLabels: SERVICE_LABELS,
      statusLabels: STATUS_LABELS,
    });
  } catch (error) {
    console.error('Order detail error:', error);
    req.flash('error', 'تعذر تحميل تفاصيل الطلب');
    res.redirect('/painter/orders');
  }
});

router.post('/orders/:id/photos',
  safeUpload(uploadCompletionPhotos.array('photos', 4), (req) => `/painter/orders/${req.params.id}`),
  async (req, res) => {
  try {
    const order = await Order.findOne({ _id: req.params.id, painter: req.session.painter._id });
    if (!order) {
      req.flash('error', 'الطلب غير موجود');
      return res.redirect('/painter/orders');
    }
    const urls = (req.files || []).map(f => uploadedFileUrl(f, 'completion-photos')).filter(Boolean);
    if (urls.length === 0) {
      req.flash('error', 'يرجى اختيار صورة واحدة على الأقل.');
      return res.redirect(`/painter/orders/${order._id}`);
    }
    order.completionPhotos = [...(order.completionPhotos || []), ...urls];
    if (!Array.isArray(order.events)) order.events = [];
    order.events.push({ status: order.status, by: 'painter', note: 'تمت إضافة صور إثبات العمل', at: new Date() });
    await order.save();
    req.flash('success', 'تمت إضافة صور العمل بنجاح');
    res.redirect(`/painter/orders/${order._id}`);
  } catch (error) {
    console.error('Order photos error:', error);
    req.flash('error', 'تعذر حفظ الصور');
    res.redirect(`/painter/orders/${req.params.id}`);
  }
});

// ==================== JOB LEADS + QUOTES ====================
async function loadAccessibleLead(req) {
  const painter = await Painter.findById(req.session.painter._id).select('location name phone').lean();
  if (!painter) return null;
  const orCond = [{ matchedPainters: painter._id }];
  if (painter.location && painter.location.wilaya) {
    orCond.push({ wilaya: painter.location.wilaya, status: { $in: ['open', 'matched'] } });
  }
  return JobRequest.findOne({ _id: req.params.id, $or: orCond });
}

router.get('/leads/:id', async (req, res) => {
  try {
    if (!/^[a-fA-F0-9]{24}$/.test(req.params.id)) return res.redirect('/painter/dashboard');
    const job = await loadAccessibleLead(req);
    if (!job) {
      req.flash('error', 'فرصة العمل غير متاحة لك');
      return res.redirect('/painter/dashboard');
    }
    const quote = await Quote.findOne({ job: job._id, painter: req.session.painter._id }).lean();
    const quotesCount = await Quote.countDocuments({ job: job._id });
    res.render('painter/lead-detail', {
      title: 'تفاصيل فرصة العمل - بينتيلو برو',
      job,
      quote,
      quotesCount,
      painter: await Painter.findById(req.session.painter._id).lean(),
      serviceLabels: SERVICE_LABELS,
    });
  } catch (error) {
    console.error('Lead detail error:', error);
    req.flash('error', 'تعذر تحميل فرصة العمل');
    res.redirect('/painter/dashboard');
  }
});

router.post('/leads/:id/quote', async (req, res) => {
  try {
    const job = await loadAccessibleLead(req);
    if (!job) {
      req.flash('error', 'فرصة العمل غير متاحة لك');
      return res.redirect('/painter/dashboard');
    }
    if (job.status === 'closed' || job.selectedQuote) {
      req.flash('info', 'تم إغلاق هذه الفرصة بالفعل.');
      return res.redirect(`/painter/leads/${job._id}`);
    }
    const price = parseInt(req.body.price, 10);
    const durationDays = parseInt(req.body.durationDays, 10) || 3;
    const message = String(req.body.message || '').trim().slice(0, 600);
    if (!Number.isFinite(price) || price < 100 || price > 50000000) {
      req.flash('error', 'يرجى إدخال سعر صحيح (100 دج على الأقل).');
      return res.redirect(`/painter/leads/${job._id}`);
    }
    if (durationDays < 1 || durationDays > 365) {
      req.flash('error', 'يرجى إدخال مدة صحيحة بالأيام.');
      return res.redirect(`/painter/leads/${job._id}`);
    }
    const existing = await Quote.findOne({ job: job._id, painter: req.session.painter._id });
    if (existing && existing.status === 'accepted') {
      req.flash('info', 'تم قبول عرضك مسبقاً.');
      return res.redirect(`/painter/leads/${job._id}`);
    }
    await Quote.findOneAndUpdate(
      { job: job._id, painter: req.session.painter._id },
      { $set: { price, durationDays, message, status: 'pending' } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    // Admin alert (speed-to-lead)
    const baseUrl = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
    const trackLink = job.trackingToken ? `${baseUrl}/ar/job/${job.trackingToken}` : '';
    sendTelegramMessage(
      `📨 <b>عرض سعر جديد من دهان</b>\n` +
      `🧑‍🎨 ${escapeTelegram(req.session.painter.name)} — ${price} دج / ${durationDays} يوم\n` +
      `📐 ${escapeTelegram(job.wilaya)} · ${job.area} م² · ${escapeTelegram(SERVICE_LABELS[job.serviceType] || job.serviceType)}\n` +
      (trackLink ? `🔗 ${trackLink}` : '')
    ).catch(() => {});
    req.flash('success', 'تم إرسال عرض السعر إلى العميل بنجاح!');
    res.redirect(`/painter/leads/${job._id}`);
  } catch (error) {
    console.error('Quote submit error:', error);
    req.flash('error', 'تعذر إرسال عرض السعر');
    res.redirect(`/painter/leads/${req.params.id}`);
  }
});

// ==================== REVIEWS + REPLIES ====================
router.get('/reviews', async (req, res) => {
  try {
    const reviews = await Review.find({ painter: req.session.painter._id, status: 'published' })
      .sort({ createdAt: -1 }).limit(60).lean();
    const avg = reviews.length ? (reviews.reduce((s, r) => s + (Number(r.rating) || 0), 0) / reviews.length) : 0;
    res.render('painter/reviews', {
      title: 'تقييمات العملاء - بينتيلو برو',
      reviews,
      avgRating: Math.round(avg * 10) / 10,
      painter: req.session.painter
    });
  } catch (error) {
    console.error('Painter reviews error:', error);
    req.flash('error', 'تعذر تحميل التقييمات');
    res.redirect('/painter/dashboard');
  }
});

router.post('/reviews/:id/reply', async (req, res) => {
  try {
    const text = String(req.body.reply || '').trim().slice(0, 600);
    if (!text) {
      req.flash('error', 'يرجى كتابة نص الرد.');
      return res.redirect('/painter/reviews');
    }
    const review = await Review.findOne({ _id: req.params.id, painter: req.session.painter._id });
    if (!review) {
      req.flash('error', 'التقييم غير موجود');
      return res.redirect('/painter/reviews');
    }
    review.painterReply = { text, at: new Date() };
    await review.save();
    req.flash('success', 'تم نشر ردك على التقييم.');
    res.redirect('/painter/reviews');
  } catch (error) {
    console.error('Review reply error:', error);
    req.flash('error', 'تعذر حفظ الرد');
    res.redirect('/painter/reviews');
  }
});

// ==================== WALLET / EARNINGS ====================
router.get('/earnings', async (req, res) => {
  try {
    const painter = await Painter.findById(req.session.painter._id).lean();
    const wallet = await getWallet(req.session.painter._id);
    const orders = await Order.find({ painter: req.session.painter._id, status: { $in: ['accepted', 'in_progress', 'completed', 'scheduled'] } })
      .sort({ createdAt: -1 }).limit(40).lean();
    res.render('painter/earnings', {
      title: 'الأرباح والمحفظة - بينتيلو برو',
      painter,
      wallet,
      orders,
      statusLabels: STATUS_LABELS,
    });
  } catch (error) {
    console.error('Earnings error:', error);
    req.flash('error', 'تعذر تحميل الأرباح');
    res.redirect('/painter/dashboard');
  }
});

router.post('/earnings/withdraw', async (req, res) => {
  try {
    const wallet = await getWallet(req.session.painter._id);
    const amount = parseInt(req.body.amount, 10);
    const method = ['ccp', 'baridimob', 'cash'].includes(req.body.method) ? req.body.method : 'ccp';
    const account = String(req.body.account || '').trim().slice(0, 120);
    const note = String(req.body.note || '').trim().slice(0, 300);

    if (!Number.isFinite(amount) || amount < 500) {
      req.flash('error', 'الحد الأدنى للسحب هو 500 دج.');
      return res.redirect('/painter/earnings');
    }
    if (amount > wallet.available) {
      req.flash('error', `المبلغ المطلوب يتجاوز رصيدك المتاح (${wallet.available} دج).`);
      return res.redirect('/painter/earnings');
    }
    if (method !== 'cash' && !account) {
      req.flash('error', 'يرجى إدخال رقم الحساب أو البطاقة.');
      return res.redirect('/painter/earnings');
    }
    const payout = await Payout.create({
      painter: req.session.painter._id,
      amount,
      method,
      account,
      note
    });
    await notifyPainter(req.session.painter._id, {
      type: 'payout',
      title: 'تم استلام طلب السحب',
      body: `طلب سحب بمبلغ ${amount} دج قيد المراجعة.`,
      link: '/painter/earnings'
    });
    sendTelegramMessage(
      `💸 <b>طلب سحب جديد</b>\n🧑‍🎨 ${escapeTelegram(req.session.painter.name)} — ${amount} دج\n` +
      `🏦 ${escapeTelegram(method)} ${escapeTelegram(account)}`
    ).catch(() => {});
    req.flash('success', `تم إرسال طلب سحب ${amount} دج (رقم ${String(payout._id).slice(-6)}) وسيتم معالجته قريباً.`);
    res.redirect('/painter/earnings');
  } catch (error) {
    console.error('Withdraw error:', error);
    req.flash('error', 'تعذر إرسال طلب السحب');
    res.redirect('/painter/earnings');
  }
});

// ==================== CHANGE PASSWORD ====================
router.post('/profile/password', async (req, res) => {
  try {
    const { currentPassword, newPassword, confirmPassword } = req.body;
    if (!currentPassword || !newPassword) {
      req.flash('error', 'يرجى ملء جميع حقول كلمة المرور.');
      return res.redirect('/painter/profile');
    }
    if (String(newPassword).length < 6) {
      req.flash('error', 'كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل.');
      return res.redirect('/painter/profile');
    }
    if (newPassword !== confirmPassword) {
      req.flash('error', 'تأكيد كلمة المرور غير مطابق.');
      return res.redirect('/painter/profile');
    }
    const painter = await Painter.findById(req.session.painter._id);
    const ok = await painter.comparePassword(currentPassword);
    if (!ok) {
      req.flash('error', 'كلمة المرور الحالية غير صحيحة.');
      return res.redirect('/painter/profile');
    }
    painter.password = newPassword; // hashed by pre-save hook
    await painter.save();
    req.flash('success', 'تم تغيير كلمة المرور بنجاح.');
    res.redirect('/painter/profile');
  } catch (error) {
    console.error('Password change error:', error);
    req.flash('error', 'تعذر تغيير كلمة المرور');
    res.redirect('/painter/profile');
  }
});

router.post('/profile/social', async (req, res) => {
  try {
    const { website, facebook, instagram } = req.body;
    const clean = (u) => String(u || '').trim().slice(0, 200);
    await Painter.findByIdAndUpdate(req.session.painter._id, {
      website: clean(website),
      facebook: clean(facebook),
      instagram: clean(instagram)
    });
    req.flash('success', 'تم تحديث روابط التواصل.');
    res.redirect('/painter/profile');
  } catch (error) {
    console.error('Social update error:', error);
    req.flash('error', 'تعذر تحديث روابط التواصل');
    res.redirect('/painter/profile');
  }
});

module.exports = router;

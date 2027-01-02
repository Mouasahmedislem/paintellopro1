const express = require('express');
const router = express.Router();
const Painter = require('../models/Painter');
const Order = require('../models/Order');
const ProductOrder = require('../models/ProductOrder');
const Payout = require('../models/Payout');
const { notifyPainter } = require('../utils/notifications');
const ADMIN_ORDER_STATUS_AR = { pending: 'قيد الانتظار', accepted: 'مقبول', in_progress: 'قيد التنفيذ', completed: 'مكتمل', cancelled: 'ملغى', scheduled: 'مجدول' };
const JobRequest = require('../models/JobRequest');
const Review = require('../models/Review');

// Admin authentication middleware
const requireAdmin = (req, res, next) => {
  if (req.session.isAdmin || (req.session.user && req.session.user.role === 'admin')) {
    return next();
  }
  req.flash('error', 'يرجى تسجيل الدخول كمسؤول للوصول إلى هذه الصفحة.');
  return res.redirect('/admin/login');
};

// Admin Login Page
router.get('/login', (req, res) => {
  if (req.session.isAdmin) return res.redirect('/admin/dashboard');
  res.render('admin/login', {
    title: 'تسجيل دخول الإدارة - بينتيلو برو',
    configured: Boolean(process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD)
  });
});

// Admin Login Submit
router.post('/login', (req, res) => {
  const { email, password } = req.body;
  const adminEmail = process.env.ADMIN_EMAIL;
  const adminPassword = process.env.ADMIN_PASSWORD;

  if (!adminEmail || !adminPassword) {
    req.flash('error', 'تسجيل دخول الإدارة غير مُفعّل. اضبط ADMIN_EMAIL وADMIN_PASSWORD في ملف .env.');
    return res.redirect('/admin/login');
  }

  if (email === adminEmail && password === adminPassword) {
    req.session.isAdmin = true;
    req.session.user = { name: 'Admin', email: adminEmail, role: 'admin' };
    return req.session.save(() => res.redirect('/admin/dashboard'));
  }

  req.flash('error', 'بيانات دخول الإدارة غير صحيحة.');
  return res.redirect('/admin/login');
});

// Admin Logout
router.get('/logout', (req, res) => {
  req.session.isAdmin = false;
  if (req.session.user?.role === 'admin') delete req.session.user;
  req.session.save(() => res.redirect('/admin/login'));
});

// Admin Dashboard
router.get('/dashboard', requireAdmin, async (req, res) => {
  try {
    const [
      totalPainters,
      pendingPainters,
      verifiedPainters,
      totalPainterOrders,
      totalStoreOrders,
      openJobs,
      totalReviews,
      revenueAgg,
      recentPainters,
      recentJobs,
      leadsLast7Days,
      ordersLast7Days
    ] = await Promise.all([
      Painter.countDocuments(),
      Painter.countDocuments({ 'verification.status': 'pending' }),
      Painter.countDocuments({ 'verification.status': 'verified' }),
      Order.countDocuments(),
      ProductOrder.countDocuments(),
      JobRequest.countDocuments({ status: { $in: ['open', 'matched'] } }),
      Review.countDocuments(),
      ProductOrder.aggregate([
        { $match: { status: { $ne: 'cancelled' } } },
        { $group: { _id: null, total: { $sum: '$totalWithShipping' } } }
      ]),
      Painter.find().sort({ createdAt: -1 }).limit(6).lean(),
      JobRequest.find().sort({ createdAt: -1 }).limit(6).populate('matchedPainters', 'name location').lean(),
      JobRequest.countDocuments({ createdAt: { $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) } }),
      Order.countDocuments({ createdAt: { $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) } })
    ]);

    res.render('admin/dashboard', {
      title: 'لوحة تحكم الإدارة - بينتيلو برو',
      stats: {
        totalPainters,
        pendingPainters,
        verifiedPainters,
        totalOrders: totalPainterOrders + totalStoreOrders,
        totalPainterOrders,
        totalStoreOrders,
        openJobs,
        totalReviews,
        leadsLast7Days,
        ordersLast7Days,
        totalRevenue: revenueAgg[0]?.total || 0
      },
      recentPainters,
      recentJobs
    });
  } catch (err) {
    console.error('Admin dashboard error:', err);
    req.flash('error', 'تعذر تحميل لوحة التحكم.');
    res.render('admin/dashboard', {
      title: 'لوحة تحكم الإدارة - بينتيلو برو',
      stats: {},
      recentPainters: [],
      recentJobs: []
    });
  }
});

// Painter Management (all, pending, verified, rejected)
router.get('/painters', requireAdmin, async (req, res) => {
  try {
    const { status = 'all' } = req.query;
    const filter = status !== 'all' ? { 'verification.status': status } : {};
    const painters = await Painter.find(filter).sort({ createdAt: -1 }).lean();

    res.render('admin/painters', {
      title: 'إدارة الدهانين - بينتيلو برو',
      painters,
      status
    });
  } catch (err) {
    console.error('Admin painters error:', err);
    req.flash('error', 'تعذر تحميل قائمة الدهانين.');
    res.redirect('/admin/dashboard');
  }
});

// Approve Painter
router.post('/painters/:id/approve', requireAdmin, async (req, res) => {
  try {
    await Painter.findByIdAndUpdate(req.params.id, {
      'verification.status': 'verified',
      'verification.verifiedAt': new Date(),
      'verification.adminNotes': req.body.notes || 'تمت الموافقة من الإدارة',
      isActive: true
    });
    req.flash('success', 'تم توثيق الدهان وتفعيل حسابه.');
  } catch (err) {
    console.error('Approve painter error:', err);
    req.flash('error', 'تعذرت الموافقة على الدهان.');
  }
  res.redirect('/admin/painters');
});

// Reject Painter
router.post('/painters/:id/reject', requireAdmin, async (req, res) => {
  try {
    await Painter.findByIdAndUpdate(req.params.id, {
      'verification.status': 'rejected',
      'verification.adminNotes': req.body.notes || 'تم الرفض من الإدارة',
      isActive: false
    });
    req.flash('warning', 'تم تعليم الدهان كمرفوض.');
  } catch (err) {
    console.error('Reject painter error:', err);
    req.flash('error', 'تعذر رفض الدهان.');
  }
  res.redirect('/admin/painters');
});

// Toggle Painter Active Status
router.post('/painters/:id/toggle-active', requireAdmin, async (req, res) => {
  try {
    const painter = await Painter.findById(req.params.id);
    if (painter) {
      painter.isActive = !painter.isActive;
      await painter.save();
      req.flash('info', `تم ${painter.isActive ? 'تفعيل' : 'تعطيل'} حساب الدهان.`);
    }
  } catch (err) {
    console.error('Toggle painter error:', err);
    req.flash('error', 'تعذر تحديث حالة الدهان.');
  }
  res.redirect('/admin/painters');
});

// Orders & Job Requests Management
router.get('/orders', requireAdmin, async (req, res) => {
  try {
    const [painterOrders, storeOrders, jobRequests] = await Promise.all([
      Order.find().sort({ createdAt: -1 }).limit(50).populate('painter', 'name phone location').lean(),
      ProductOrder.find().sort({ createdAt: -1 }).limit(50).lean(),
      JobRequest.find().sort({ createdAt: -1 }).limit(50).populate('matchedPainters', 'name phone').lean()
    ]);

    res.render('admin/orders', {
      title: 'الطلبات والعملاء - بينتيلو برو',
      painterOrders,
      storeOrders,
      jobRequests
    });
  } catch (err) {
    console.error('Admin orders error:', err);
    req.flash('error', 'تعذر تحميل الطلبات.');
    res.redirect('/admin/dashboard');
  }
});

// Update Store Order Status
router.post('/store-orders/:id/status', requireAdmin, async (req, res) => {
  const allowed = ['pending', 'confirmed', 'shipped', 'delivered', 'cancelled'];
  if (!allowed.includes(req.body.status)) {
    req.flash('error', 'حالة غير صالحة.');
    return res.redirect('/admin/orders');
  }
  try {
    await ProductOrder.findByIdAndUpdate(req.params.id, { status: req.body.status });
    req.flash('success', `تم تحديث حالة طلب المتجر إلى: ${({ pending: 'قيد الانتظار', confirmed: 'مؤكد', shipped: 'تم الشحن', delivered: 'تم التوصيل', cancelled: 'ملغى' })[req.body.status] || req.body.status}.`);
  } catch (err) {
    console.error('Update store order error:', err);
    req.flash('error', 'تعذر تحديث طلب المتجر.');
  }
  res.redirect('/admin/orders');
});

// Update Painter Order Status
router.post('/painter-orders/:id/status', requireAdmin, async (req, res) => {
  const allowed = ['pending', 'accepted', 'in_progress', 'completed', 'cancelled', 'scheduled'];
  if (!allowed.includes(req.body.status)) {
    req.flash('error', 'حالة غير صالحة.');
    return res.redirect('/admin/orders');
  }
  try {
    const order = await Order.findById(req.params.id);
    if (!order) {
      req.flash('error', 'الطلب غير موجود.');
      return res.redirect('/admin/orders');
    }
    const prev = order.status;
    if (prev === req.body.status) {
      req.flash('info', 'الحالة لم تتغير.');
      return res.redirect('/admin/orders');
    }
    order.status = req.body.status;
    if (req.body.status === 'completed') order.completedAt = new Date();
    if (!Array.isArray(order.events)) order.events = [];
    order.events.push({
      status: req.body.status,
      by: 'admin',
      note: `تم تغيير الحالة من «${ADMIN_ORDER_STATUS_AR[prev] || prev}» إلى «${ADMIN_ORDER_STATUS_AR[req.body.status] || req.body.status}»`,
      at: new Date()
    });
    await order.save();
    if (req.body.status === 'completed') {
      await Painter.findByIdAndUpdate(order.painter, { $inc: { completedJobs: 1, loyaltyPoints: 50 } });
    }
    await notifyPainter(order.painter, {
      type: 'order',
      title: 'تحديث حالة الطلب من الإدارة',
      body: `الطلب #${String(order._id).slice(-6)}: ${ADMIN_ORDER_STATUS_AR[req.body.status] || req.body.status}`,
      link: `/painter/orders/${order._id}`
    });
    req.flash('success', `تم تحديث حالة طلب الدهان إلى: ${ADMIN_ORDER_STATUS_AR[req.body.status] || req.body.status}.`);
  } catch (err) {
    console.error('Update painter order error:', err);
    req.flash('error', 'تعذر تحديث طلب الدهان.');
  }
  res.redirect('/admin/orders');
});

// Payouts (painter wallet withdrawals)
router.get('/payouts', requireAdmin, async (req, res) => {
  try {
    const payouts = await Payout.find()
      .populate('painter', 'name phone businessName')
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    res.render('admin/payouts', {
      title: 'طلبات سحب الأرباح - بينتيلو برو',
      payouts,
      methodLabels: { ccp: 'حساب بريدي CCP', baridimob: 'بطاقة بريدي موب', cash: 'نقداً' },
      statusLabels: { pending: 'قيد الانتظار', paid: 'تم الدفع', rejected: 'مرفوض' }
    });
  } catch (err) {
    console.error('Admin payouts error:', err);
    req.flash('error', 'تعذر تحميل طلبات السحب.');
    res.redirect('/admin/dashboard');
  }
});

router.post('/payouts/:id/status', requireAdmin, async (req, res) => {
  try {
    const status = ['pending', 'paid', 'rejected'].includes(req.body.status) ? req.body.status : null;
    if (!status) {
      req.flash('error', 'حالة غير صالحة.');
      return res.redirect('/admin/payouts');
    }
    const payout = await Payout.findById(req.params.id);
    if (!payout) {
      req.flash('error', 'طلب السحب غير موجود.');
      return res.redirect('/admin/payouts');
    }
    payout.status = status;
    payout.adminNote = String(req.body.adminNote || '').slice(0, 300);
    if (status !== 'pending') payout.processedAt = new Date();
    await payout.save();
    const labels = { paid: 'تم دفع مبلغ السحب', rejected: 'تم رفض طلب السحب' };
    if (labels[status]) {
      await notifyPainter(payout.painter, {
        type: 'payout',
        title: labels[status],
        body: `المبلغ: ${payout.amount} دج${payout.adminNote ? ' — ' + payout.adminNote : ''}`,
        link: '/painter/earnings'
      });
    }
    req.flash('success', 'تم تحديث حالة طلب السحب.');
  } catch (err) {
    console.error('Admin payout status error:', err);
    req.flash('error', 'تعذر تحديث طلب السحب.');
  }
  res.redirect('/admin/payouts');
});

// Delete / hide review
router.post('/reviews/:id/toggle', requireAdmin, async (req, res) => {
  try {
    const review = await Review.findById(req.params.id);
    if (review) {
      review.status = review.status === 'published' ? 'hidden' : 'published';
      await review.save();
      await Review.recomputePainterRating(review.painter);
    }
  } catch (err) {
    console.error('Toggle review error:', err);
  }
  res.redirect('/admin/dashboard');
});

module.exports = router;

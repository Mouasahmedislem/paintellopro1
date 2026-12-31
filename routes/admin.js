const express = require('express');
const router = express.Router();
const Painter = require('../models/Painter');
const Order = require('../models/Order');
const ProductOrder = require('../models/ProductOrder');
const JobRequest = require('../models/JobRequest');
const Review = require('../models/Review');

// Admin authentication middleware
const requireAdmin = (req, res, next) => {
  if (req.session.isAdmin || (req.session.user && req.session.user.role === 'admin')) {
    return next();
  }
  req.flash('error', 'Please sign in as admin to access this page.');
  return res.redirect('/admin/login');
};

// Admin Login Page
router.get('/login', (req, res) => {
  if (req.session.isAdmin) return res.redirect('/admin/dashboard');
  res.render('admin/login', {
    title: 'Admin Login - Paintello Pro',
    configured: Boolean(process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD)
  });
});

// Admin Login Submit
router.post('/login', (req, res) => {
  const { email, password } = req.body;
  const adminEmail = process.env.ADMIN_EMAIL;
  const adminPassword = process.env.ADMIN_PASSWORD;

  if (!adminEmail || !adminPassword) {
    req.flash('error', 'Admin login is not configured. Set ADMIN_EMAIL and ADMIN_PASSWORD in .env.');
    return res.redirect('/admin/login');
  }

  if (email === adminEmail && password === adminPassword) {
    req.session.isAdmin = true;
    req.session.user = { name: 'Admin', email: adminEmail, role: 'admin' };
    return req.session.save(() => res.redirect('/admin/dashboard'));
  }

  req.flash('error', 'Invalid admin credentials.');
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
      title: 'Admin Dashboard - Paintello Pro',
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
    req.flash('error', 'Error loading dashboard.');
    res.render('admin/dashboard', {
      title: 'Admin Dashboard - Paintello Pro',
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
      title: 'Manage Painters - Paintello Pro',
      painters,
      status
    });
  } catch (err) {
    console.error('Admin painters error:', err);
    req.flash('error', 'Error loading painters.');
    res.redirect('/admin/dashboard');
  }
});

// Approve Painter
router.post('/painters/:id/approve', requireAdmin, async (req, res) => {
  try {
    await Painter.findByIdAndUpdate(req.params.id, {
      'verification.status': 'verified',
      'verification.verifiedAt': new Date(),
      'verification.adminNotes': req.body.notes || 'Approved by admin',
      isActive: true
    });
    req.flash('success', 'Painter verified and activated.');
  } catch (err) {
    console.error('Approve painter error:', err);
    req.flash('error', 'Failed to approve painter.');
  }
  res.redirect('/admin/painters');
});

// Reject Painter
router.post('/painters/:id/reject', requireAdmin, async (req, res) => {
  try {
    await Painter.findByIdAndUpdate(req.params.id, {
      'verification.status': 'rejected',
      'verification.adminNotes': req.body.notes || 'Rejected by admin',
      isActive: false
    });
    req.flash('warning', 'Painter marked as rejected.');
  } catch (err) {
    console.error('Reject painter error:', err);
    req.flash('error', 'Failed to reject painter.');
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
      req.flash('info', `Painter ${painter.isActive ? 'activated' : 'deactivated'}.`);
    }
  } catch (err) {
    console.error('Toggle painter error:', err);
    req.flash('error', 'Failed to update painter status.');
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
      title: 'Orders & Leads - Paintello Pro',
      painterOrders,
      storeOrders,
      jobRequests
    });
  } catch (err) {
    console.error('Admin orders error:', err);
    req.flash('error', 'Error loading orders.');
    res.redirect('/admin/dashboard');
  }
});

// Update Store Order Status
router.post('/store-orders/:id/status', requireAdmin, async (req, res) => {
  const allowed = ['pending', 'confirmed', 'shipped', 'delivered', 'cancelled'];
  if (!allowed.includes(req.body.status)) {
    req.flash('error', 'Invalid status.');
    return res.redirect('/admin/orders');
  }
  try {
    await ProductOrder.findByIdAndUpdate(req.params.id, { status: req.body.status });
    req.flash('success', `Store order updated to ${req.body.status}.`);
  } catch (err) {
    console.error('Update store order error:', err);
    req.flash('error', 'Failed to update store order.');
  }
  res.redirect('/admin/orders');
});

// Update Painter Order Status
router.post('/painter-orders/:id/status', requireAdmin, async (req, res) => {
  const allowed = ['pending', 'accepted', 'in_progress', 'completed', 'cancelled'];
  if (!allowed.includes(req.body.status)) {
    req.flash('error', 'Invalid status.');
    return res.redirect('/admin/orders');
  }
  try {
    const update = { status: req.body.status };
    if (req.body.status === 'completed') update.completedAt = new Date();
    const order = await Order.findByIdAndUpdate(req.params.id, update, { new: true });
    if (order && req.body.status === 'completed') {
      await Painter.findByIdAndUpdate(order.painter, { $inc: { completedJobs: 1, loyaltyPoints: 50 } });
    }
    req.flash('success', `Painter order updated to ${req.body.status}.`);
  } catch (err) {
    console.error('Update painter order error:', err);
    req.flash('error', 'Failed to update painter order.');
  }
  res.redirect('/admin/orders');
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

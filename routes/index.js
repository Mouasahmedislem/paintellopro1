const express = require('express');
const router = express.Router();
const Product = require('../models/Product');
const Painter = require('../models/Painter');
const Order = require('../models/Order'); // make sure this is imported if used
const Review = require('../models/Review');
const bcrypt = require('bcrypt');
const sendMetaCAPIEvent = require('../services/metaCapi');
const getCleanUserData = require('../utils/userData');
const wilayas = require('../utils/wilayas');
const { uploadIdCard, deleteFromCloudinary, checkCloudinaryUrl } = require('../utils/cloudinary');
var Cart = require("../models/cart");
const { createPayment, verifyPayment } = require('../helpers/chargily');
const { sendPurchaseForDeliveredCOD } = require('../helpers/deliveryEvents');
const ProductOrder = require('../models/ProductOrder');
const { sendTelegramMessage } = require('../helpers/telegram');
const { isBotRequest } = require('../utils/botDetection');
const { calculateShipping } = require('../utils/shippingRates');

const DELIVERY_SECRET = process.env.DELIVERY_SECRET;


function generateEventId() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0, v = c == 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
}
// Real homepage stats from the database (replaces hardcoded marketing numbers)
async function getHomeStats() {
  const empty = { totalPainters: 0, completedJobs: 0, wilayasCovered: 0, avgRating: 0, wilayaCounts: {} };
  try {
    const verified = { 'verification.status': 'verified', isActive: true };
    const [totals, wilayaAgg, ratingAgg] = await Promise.all([
      Painter.aggregate([
        { $match: verified },
        { $group: { _id: null, totalPainters: { $sum: 1 }, completedJobs: { $sum: { $ifNull: ['$completedJobs', 0] } } } }
      ]),
      Painter.aggregate([
        { $match: { ...verified, 'location.wilaya': { $nin: [null, ''] } } },
        { $group: { _id: '$location.wilaya', count: { $sum: 1 } } },
        { $sort: { count: -1 } }
      ]),
      Painter.aggregate([
        { $match: { 'verification.status': 'verified', rating: { $gt: 0 } } },
        { $group: { _id: null, avgRating: { $avg: '$rating' } } }
      ])
    ]);
    const wilayaCounts = {};
    wilayaAgg.forEach(w => { wilayaCounts[w._id] = w.count; });
    return {
      totalPainters: totals[0]?.totalPainters || 0,
      completedJobs: totals[0]?.completedJobs || 0,
      wilayasCovered: wilayaAgg.length,
      avgRating: ratingAgg[0]?.avgRating ? Math.round(ratingAgg[0].avgRating * 10) / 10 : 0,
      wilayaCounts
    };
  } catch (err) {
    console.error('getHomeStats error:', err.message);
    return empty;
  }
}
// Add to Cart – from product page "Buy Now" button
router.get('/products/add-to-cart/:id', async (req, res) => {
  try {
    const productId = req.params.id;
    const rawQty = parseInt(req.query.qty, 10);
    const quantity = Number.isInteger(rawQty) && rawQty > 0 ? Math.min(rawQty, 100) : 1;
    const product = await Product.findById(productId);
    if (!product) return res.status(404).send('Product not found');

    // Simple cart on session
    if (!req.session.cart) {
      req.session.cart = { items: {}, totalQty: 0, totalPrice: 0 };
    }
    const cart = req.session.cart;

    if (cart.items[productId]) {
      cart.items[productId].qty += quantity;
      cart.items[productId].price += product.price * quantity;
    } else {
      cart.items[productId] = {
        item: {
          _id: product._id,
          name: product.name,
          price: product.price,
          image: product.images?.[0] || product.image
        },
        qty: quantity,
        price: product.price * quantity
      };
    }

    // Recalculate totals
    cart.totalQty = 0;
    cart.totalPrice = 0;
    for (const id in cart.items) {
      cart.totalQty += cart.items[id].qty;
      cart.totalPrice += cart.items[id].price;
    }
// FIXED FINAL: AddToCart CAPI deduped with same eventId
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
      }).catch(()=>{});
    }
    res.redirect('/checkout');
  } catch (err) {
    console.error(err);
    res.status(500).send('Server error');
  }
});


// ==================== HOME ROUTES (SEO-safe: CAPI skipped for bots inside metaCapi/userData) ====================
router.get('/', async (req, res) => {
  try {
    const featuredPainters = await Painter.find({
      'verification.status': 'verified',
      'isActive': true
    })
      .sort({ rating: -1, completedJobs: -1 })
      .limit(6)
      .select('name experience pricePerSqm specialization rating completedJobs profilePicture location');

    const featuredProducts = await Product.find({ featured: true })
      .sort({ createdAt: -1 })
      .limit(8);

    const stats = await getHomeStats();

    const reviewAgg = featuredPainters.length
      ? await Review.aggregate([
          { $match: { painter: { $in: featuredPainters.map(p => p._id) }, status: 'published' } },
          { $group: { _id: '$painter', count: { $sum: 1 } } }
        ])
      : [];
    const reviewCounts = {};
    reviewAgg.forEach(r => { reviewCounts[String(r._id)] = r.count; });

    const userData = getCleanUserData(req);
    const pageViewId = generateEventId();

    if (userData) {
      await sendMetaCAPIEvent({
        eventName: 'PageView',
        eventId: pageViewId,
        userData,
        eventSourceUrl: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
        testEventCode: req.query.test_event_code || process.env.FB_TEST_EVENT_CODE,
      });
    }

    res.render('index', {
      title: 'Paintello Pro - Find Professional Painters in Algeria',
      featuredPainters,
      featuredProducts,
      stats,
      reviewCounts,
      user: req.session.user || null,
      sessionPainter: req.session.painter || null,
      painter: null,
      metaEventIdPageView: pageViewId,
    });
  } catch (error) {
    console.error('Home page error:', error);
    res.render('index', {
      title: 'Paintello Pro - Find Professional Painters in Algeria',
      featuredPainters: [],
      featuredProducts: [],
      stats: { totalPainters: 0, completedJobs: 0, wilayasCovered: 0, avgRating: 0, wilayaCounts: {} },
      user: req.session.user || null,
      sessionPainter: req.session.painter || null,
      painter: null,
      metaEventIdPageView: '',
    });
  }
});

// Arabic home (SEO-safe)
router.get('/ar', async (req, res) => {
  try {
    const featuredPainters = await Painter.find({
      'verification.status': 'verified',
      'isActive': true
    })
      .sort({ rating: -1, completedJobs: -1 })
      .limit(6)
      .select('name experience pricePerSqm specialization rating completedJobs profilePicture location');

    const featuredProducts = await Product.find({ featured: true })
      .sort({ createdAt: -1 })
      .limit(8);

    const stats = await getHomeStats();

    const reviewAgg = featuredPainters.length
      ? await Review.aggregate([
          { $match: { painter: { $in: featuredPainters.map(p => p._id) }, status: 'published' } },
          { $group: { _id: '$painter', count: { $sum: 1 } } }
        ])
      : [];
    const reviewCounts = {};
    reviewAgg.forEach(r => { reviewCounts[String(r._id)] = r.count; });

    const userData = getCleanUserData(req);
    const pageViewId = generateEventId();

    if (userData) {
      await sendMetaCAPIEvent({
        eventName: 'PageView',
        eventId: pageViewId,
        userData,
        eventSourceUrl: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
        testEventCode: req.query.test_event_code || process.env.FB_TEST_EVENT_CODE,
      });
    }

    res.render('ar/index', {
      title: 'بينتيلو برو - منصة الدهانين المحترفين في الجزائر',
      featuredPainters,
      featuredProducts,
      stats,
      reviewCounts,
      user: req.session.user || null,
      sessionPainter: req.session.painter || null,
      painter: null,
      metaEventIdPageView: pageViewId,
    });
  } catch (error) {
    console.error('Arabic home page error:', error);
    res.render('ar/index', {
      title: 'بينتيلو برو - منصة الدهانين المحترفين في الجزائر',
      featuredPainters: [],
      featuredProducts: [],
      stats: { totalPainters: 0, completedJobs: 0, wilayasCovered: 0, avgRating: 0, wilayaCounts: {} },
      user: req.session.user || null,
      sessionPainter: req.session.painter || null,
      painter: null,
      metaEventIdPageView: '',
    });
  }
});

// ==================== ARABIC PAINTER ROUTES (explicit paths before any /:id) ====================
router.get('/ar/painters', async (req, res) => {
  // ... (your existing Arabic painters search route – unchanged)
  try {
    const { wilaya, specialization, minRating, maxPrice, minExperience, availability, sort = 'rating' } = req.query;
    let query = { 'verification.status': 'verified', 'isActive': true };
    if (wilaya && wilaya !== 'all') query['location.wilaya'] = wilaya;
    if (specialization) query['specialization'] = Array.isArray(specialization) ? { $in: specialization } : specialization;
    if (minRating) query['rating'] = { $gte: parseFloat(minRating) };
    if (maxPrice) query['pricePerSqm'] = { $lte: parseInt(maxPrice) };
    if (minExperience) query['experience'] = { $gte: parseInt(minExperience) };
    if (availability === 'true') query['availability'] = 'available';
    let sortOptions = {};
    switch (sort) {
      case 'rating': sortOptions = { rating: -1, completedJobs: -1 }; break;
      case 'experience': sortOptions = { experience: -1, rating: -1 }; break;
      case 'price_low': sortOptions = { pricePerSqm: 1 }; break;
      case 'price_high': sortOptions = { pricePerSqm: -1 }; break;
      default: sortOptions = { rating: -1 };
    }
    const painters = await Painter.find(query)
      .select('name experience pricePerSqm specialization rating completedJobs profilePicture location portfolio verification availability')
      .sort(sortOptions);
    res.render('public/paintersar', {
      title: 'ابحث عن دهانين - بينتيلو برو',
      painters, wilayas, query: req.query,
      user: req.session.user || null, lang: 'ar'
    });
  } catch (error) {
    console.error('Public painters search error:', error);
    res.render('public/paintersar', {
      title: 'ابحث عن دهانين - بينتيلو برو',
      painters: [], wilayas, query: {},
      error: 'خطأ في تحميل الدهانين', lang: 'ar'
    });
  }
});

router.get('/ar/painters/:id', async (req, res) => {
  // ... (your existing Arabic painter profile route – unchanged)
  try {
    if (!req.params.id || req.params.id.length !== 24) {
      return res.status(404).render('error', {
        title: 'الدهان غير موجود', message: 'صيغة معرف الدهان غير صالحة.', lang: 'ar'
      });
    }
    const painter = await Painter.findById(req.params.id)
      .select('name experience pricePerSqm specialization rating completedJobs profilePicture location portfolio bio verification availability teamSize businessName');
    if (!painter) return res.status(404).render('error', {
      title: 'الدهان غير موجود', message: 'الدهان الذي تبحث عنه غير موجود.', lang: 'ar'
    });
    const recentJobs = await Order.find({ 'painter.id': painter._id, status: 'completed' })
      .sort({ completedAt: -1 }).limit(5).select('serviceType budget completedAt').populate('client', 'name');
    res.render('painter-profile', {
      title: `${painter.name} - دهان محترف - بينتيلو برو`,
      painter, recentJobs, user: req.session.user || null,
      isVerified: painter.verification.status === 'verified',
      isActive: painter.isActive, lang: 'ar'
    });
  } catch (error) {
    console.error('Public painter profile error:', error);
    if (error.name === 'CastError') return res.status(400).render('error', {
      title: 'معرف دهان غير صالح', message: 'صيغة معرف الدهان غير صالحة.', lang: 'ar'
    });
    res.status(500).render('error', {
      title: 'خطأ', message: 'حدث خطأ أثناء تحميل ملف الدهان.', lang: 'ar'
    });
  }
});



// Product listing Arabic (SEO-safe)
router.get('/products/ar', async (req, res) => {
  try {
    const products = await Product.find({ featured: true }).sort({ createdAt: -1 });
    const pageViewId = generateEventId();
    const userData = getCleanUserData(req);

    if (userData) {
      // Non-blocking CAPI PageView with same ID as browser
      sendMetaCAPIEvent({
        eventName: 'PageView',
        eventId: pageViewId,
        userData,
        eventSourceUrl: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
        testEventCode: req.query.test_event_code || process.env.FB_TEST_EVENT_CODE,
      }).catch(()=>{});
    }

    res.render('ar/products/index', {
      title: 'Paintello Pro - منتجات الدهان',
      products,
      metaEventIdPageView: pageViewId,
      user: req.session.user || null,
      sessionPainter: req.session.painter || null,
      fbPixelId: process.env.FB_PIXEL_ID
    });
  } catch (err) {
    console.error('products/ar error', err);
    res.status(500).send('Server Error');
  }
});

// Product listing English (SEO-safe)
router.get('/products', async (req, res) => {
  try {
    const products = await Product.find({ featured: true }).sort({ createdAt: -1 });
    const pageViewId = generateEventId();
    const userData = getCleanUserData(req);

    if (userData) {
      sendMetaCAPIEvent({
        eventName: 'PageView',
        eventId: pageViewId,
        userData,
        eventSourceUrl: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
        testEventCode: req.query.test_event_code || process.env.FB_TEST_EVENT_CODE,
      }).catch(()=>{});
    }

    res.render('products/index', {
      title: 'Paintello Pro - Products',
      products,
      metaEventIdPageView: pageViewId,
      user: req.session.user || null,
      sessionPainter: req.session.painter || null,
      fbPixelId: process.env.FB_PIXEL_ID
    });
  } catch (err) {
    res.status(500).send('Server Error');
  }
});



router.get('/products/:id', async (req, res) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).render('error', { title: 'Product Not Found', message: 'This product does not exist or was removed.', error: { status: 404 } });

    const relatedProducts = await Product.find({
      category: product.category,
      _id: { $ne: product._id }
    }).sort({ createdAt: -1 }).limit(8);

    const userData = getCleanUserData(req);
    const pageViewId = generateEventId();
    const viewContentId = generateEventId();
    const addToCartId = generateEventId();

    if (userData) {
      // 1. PageView CAPI dedup with header
      sendMetaCAPIEvent({
        eventName: 'PageView',
        eventId: pageViewId,
        userData,
        eventSourceUrl: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
        testEventCode: req.query.test_event_code || process.env.FB_TEST_EVENT_CODE,
      }).catch(()=>{});

      // 2. ViewContent CAPI dedup with product.ejs
      sendMetaCAPIEvent({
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
      }).catch(()=>{});
    }

    res.render('ar/products/product', {
      title: product.name + ' - Paintello Pro',
      product,
      relatedProducts,
      metaEventIdPageView: pageViewId,
      metaEventIdView: viewContentId,
      metaEventIdCart: addToCartId,
      user: req.session.user || null,
      sessionPainter: req.session.painter || null,
      whatsappPhone: process.env.WHATSAPP_PHONE || '213796530868',
      fbPixelId: process.env.FB_PIXEL_ID
    });
  } catch (error) {
    console.error('Product detail error:', error);
    if (error.name === 'CastError') return res.status(400).send('Invalid product ID');
    res.status(500).send('Server Error');
  }
});


// Use it in your routes
router.get('/validate-profile-picture', async (req, res) => {
  try {
    if (!req.session?.painter?._id) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const painter = await Painter.findById(req.session.painter._id);
    if (!painter) {
      return res.status(404).json({ error: 'Painter not found' });
    }

    const url = painter.profilePicture?.url;
    if (!url) {
      return res.json({ hasProfilePicture: false, message: 'No profile picture found' });
    }

    const isValid = typeof checkCloudinaryUrl === 'function' ? await checkCloudinaryUrl(url) : true;
    res.json({
      hasProfilePicture: true,
      url,
      isValid,
      message: isValid ? 'Profile picture URL is valid' : 'Profile picture URL is invalid'
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
// Painter Login Page - FIXED VERSION

router.get('/auth/login-painter', (req, res) => {
  if (req.session.painter && req.session.painter.role === 'painter') {
    return res.redirect('/painter/dashboard');
  }
  const pageViewId = generateEventId();

  res.render('auth/login-painter', {
    title: 'Painter Login - Paintello Pro',
    user: req.session.user || null,
    sessionPainter: req.session.painter || null,
    painter: null,
    metaEventIdPageView: pageViewId,
  });
});

// Painter Registration Routes
// ---------- PAINTER REGISTRATION PAGE ----------
router.get('/auth/register-painter', (req, res) => {
  // no need to generate a CompleteRegistration ID here
  const pageViewId = generateEventId();

  res.render('auth/register-painter', {
    title: 'انضم كدهان - بينتيلو برو',
    wilayas,
    oldInput: req.flash('oldInput')[0] || {},
    error: req.flash('error'),
    success: req.flash('success'),
    warning: req.flash('warning'),
    info: req.flash('info'),
    user: req.session.user || null,
    sessionPainter: req.session.painter || null,
    painter: null,
    metaEventIdPageView: pageViewId,   // only PageView remains
    // NO metaEventIdCompleteRegistration here
  });
});

// 🎨 Painter Registration (with flash messages)
// ---------- PAINTER REGISTRATION POST ----------
router.post('/auth/register-painter', uploadIdCard.single('idCard'), async (req, res) => {
  try {
    const {
      name, phone, email, password, confirmPassword,
      experience, pricePerSqm, specialization,
      wilaya, wilayaNumber, address
    } = req.body;

    const oldInput = req.body;

    // ---- validation ----
    if (!name || !phone || !email || !password || !confirmPassword || !experience || !pricePerSqm || !specialization || !wilaya || !address) {
      req.flash('error', '⚠️ Please fill in all required fields.');
      req.flash('oldInput', oldInput);
      return res.redirect('/auth/register-painter');
    }
    if (password !== confirmPassword) {
      req.flash('error', '❌ Passwords do not match.');
      req.flash('oldInput', oldInput);
      return res.redirect('/auth/register-painter');
    }
    const existingPainter = await Painter.findOne({ $or: [{ email }, { phone }] });
    if (existingPainter) {
      req.flash('warning', '⚠️ Account already exists. Please log in.');
      req.flash('oldInput', oldInput);
      return res.redirect('/auth/login-painter');
    }
    if (!req.file || !req.file.path) {
      req.flash('error', '🪪 Please upload a valid ID card.');
      req.flash('oldInput', oldInput);
      return res.redirect('/auth/register-painter');
    }

    // ---- create painter ----
    const painter = new Painter({
      name,
      phone,
      email,
      password,
      experience,
      pricePerSqm,
      specialization: Array.isArray(specialization) ? specialization : [specialization],
      location: { wilaya, wilayaNumber, address },
      profilePicture: { url: '', publicId: '' },
      verification: {
        idCard: {
          url: req.file.path,
          publicId: req.file.filename,
          uploadedAt: new Date()
        },
        status: 'pending',
        adminNotes: 'Awaiting verification',
        verifiedAt: null
      },
      isActive: false
    });

    await painter.save();

        // ----- CAPI CompleteRegistration (already working) -----
    const userData = getCleanUserData(req);
    // Use the same ID for both CAPI and browser
    const completeRegistrationId = generateEventId();

    if (userData) {
      await sendMetaCAPIEvent({
        eventName: 'CompleteRegistration',
        eventId: completeRegistrationId,
        userData,
        customData: {
          registration_method: 'painter_signup',
          experience: req.body.experience,
          specialization: Array.isArray(req.body.specialization) ? req.body.specialization.join(', ') : req.body.specialization,
          wilaya: req.body.wilaya,
        },
        eventSourceUrl: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
        testEventCode: req.query.test_event_code || process.env.FB_TEST_EVENT_CODE,
      });
    }

    // ----- Store event ID for browser pixel (will be used on the success page) -----
    req.session.pendingCompleteRegistration = completeRegistrationId;

    // ---- success ----
    console.log(`🆕 New painter registered: ${name} (${email})`);
    req.flash('success', '🎉 Registration successful! Your account is pending verification.');
    // Redirect to the intermediate success page
    return res.redirect('/auth/register-painter/success');

  } catch (error) {
    console.error('Painter registration error:', error);
    if (req.file && req.file.filename) {
      await deleteFromCloudinary(req.file.filename);
    }
    req.flash('error', '❗ An unexpected error occurred.');
    req.flash('oldInput', req.body);
    return res.redirect('/auth/register-painter');
  }
});

router.get('/auth/register-painter/success', (req, res) => {
  const completeRegistrationId = req.session.pendingCompleteRegistration;
  delete req.session.pendingCompleteRegistration;

  if (!completeRegistrationId) {
    return res.redirect('/auth/login-painter');
  }

  res.render('auth/registration-pending', {
    completeRegistrationId,
    loginUrl: '/auth/login-painter',
    fbPixelId: process.env.FB_PIXEL_ID,
    // No need for header partial – it's a standalone page
  });
});

// Handle painter registration with Cloudinary ID card upload
// 🎨 Painter Login Route (Final Flash Version)
router.post('/auth/login-painter', async (req, res) => {
  try {
    const { email, password } = req.body;
    const formData = { email };

    // Validation
    if (!email || !password) {
      req.flash('error', '⚠️ Please enter both your email and password.');
      req.flash('oldInput', formData);
      return res.redirect('/auth/login-painter');
    }

    // Find painter
    const painter = await Painter.findOne({ email });
    if (!painter) {
      req.flash('info', 'ℹ️ No account found with this email. You can register as a painter below.');
      req.flash('oldInput', formData);
      return res.redirect('/auth/register-painter');
    }

    // Check password
    const isMatch = await painter.comparePassword(password);
    if (!isMatch) {
      req.flash('error', '❌ Incorrect password. Please try again or contact support if forgotten.');
      req.flash('oldInput', formData);
      return res.redirect('/auth/login-painter');
    }

    // Verification status
    if (painter.verification.status !== 'verified') {
      let message = '';
      switch (painter.verification.status) {
        case 'pending':
          message = '🕒 Your account is still pending verification. We will contact you once approved.';
          break;
        case 'rejected':
          message = '🚫 Your verification was rejected. Please contact support for more details.';
          break;
        default:
          message = '⚠️ Your account must be verified before logging in.';
      }
      req.flash('warning', message);
      req.flash('oldInput', formData);
      return res.redirect('/auth/login-painter');
    }

    // Account active
    if (!painter.isActive) {
      req.flash('error', '🚫 Your account has been deactivated. Please contact support to reactivate it.');
      req.flash('oldInput', formData);
      return res.redirect('/auth/login-painter');
    }

    // ----- SUCCESS – Set session -----
    req.session.painter = {
      _id: painter._id,
      name: painter.name,
      email: painter.email,
      phone: painter.phone,
      role: 'painter',
      profilePicture: painter.profilePicture,
      verification: painter.verification
    };
    req.session.user = {
      _id: painter._id,
      name: painter.name,
      email: painter.email,
      phone: painter.phone,
      role: 'painter'
    };

    // Save session and redirect
    req.session.save((err) => {
      if (err) {
        console.error('Session save error:', err);
        req.flash('error', '⚠️ Login failed due to session issue. Please try again.');
        return res.redirect('/auth/login-painter');
      }

      console.log(`✅ Painter logged in: ${painter.name} (${painter.email})`);
      req.flash('success', `🎉 Welcome back, ${painter.name}!`);
      res.redirect('/painter/dashboard');
    });

  } catch (error) {
    console.error('Painter login error:', error);
    req.flash('error', '❗ An unexpected error occurred during login. Please try again later.');
    req.flash('oldInput', req.body);
    res.redirect('/auth/login-painter');
  }
});



const painterRoutes = require('./painter');

// Mount painter routes
router.use('/painter', painterRoutes);

// Add this to your routes/index.js
const clientRoutes = require('./client');

// Mount client routes
router.use('/client', clientRoutes);

// Logout route
router.get('/logout', (req, res) => {
  console.log('🚪 Logging out user:', req.session.user ? req.session.user.name : 'No user');
  console.log('🚪 Logging out painter:', req.session.painter ? req.session.painter.name : 'No painter');
  
  // Destroy the session
  req.session.destroy((err) => {
    if (err) {
      console.error('Logout error:', err);
      return res.redirect('/painter/dashboard');
    }
    
    // Clear the session cookie
    res.clearCookie('connect.sid');
    
    console.log('✅ User logged out successfully');
    res.redirect('/');
  });
});

// Alternative logout with flash message
router.post('/logout', (req, res) => {
  req.session.destroy((err) => {
    if (err) {
      console.error('Logout error:', err);
      return res.redirect('/painter/dashboard');
    }

    res.clearCookie('connect.sid');
    res.redirect('/');
  });
});

// -------------------- CHECKOUT GET (render page) --------------------

router.get('/checkout', async (req, res) => {
  if (!req.session.cart || !req.session.cart.totalQty) {
    return res.redirect('/products/ar');
  }
  try {
    const cart = req.session.cart;
    const pageViewId = generateEventId();
    const userData = getCleanUserData(req);

    if (userData) {
      sendMetaCAPIEvent({
        eventName: 'PageView',
        eventId: pageViewId,
        userData,
        eventSourceUrl: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
        testEventCode: req.query.test_event_code || process.env.FB_TEST_EVENT_CODE,
      }).catch(()=>{});
    }

    res.render('checkout', {
      title: 'إتمام الطلب - Paintello Pro',
      cart,
      user: req.session.user || null,
      sessionPainter: req.session.painter || null,
      metaEventIdPageView: pageViewId,
      fbPixelId: process.env.FB_PIXEL_ID
    });
  } catch (error) {
    console.error('Checkout GET error:', error);
    res.redirect('/');
  }
});


// -------------------- CHECKOUT POST (server-side shipping + safe lock release) --------------------
router.post('/checkout', async (req, res) => {
  if (req.session.checkoutLock) {
    console.log('⚠ Double checkout blocked');
    return res.redirect('/confirmation');
  }
  req.session.checkoutLock = true;
  const releaseLock = () => {
    req.session.checkoutLock = false;
  };

  try {
    await new Promise(r => req.session.save(r));
    // 1. Validate session cart
    if (!req.session.cart || !req.session.cart.totalQty) {
      releaseLock();
      return res.redirect('/products');
    }

    // 2. Grab the cart ONCE and keep a reference
    const cart = req.session.cart;

    // 3. Get form fields (shippingFee & deliveryDelay are computed server-side, NOT trusted from body)
    const {
      firstName, lastName, address, city, commune, numero, paymentMethod
    } = req.body;

    // 4. Read updated quantities safely (reject zero/negative/NaN)
    const newQtys = req.body.qtys || {};
    let adjustedTotalPrice = 0;
    let adjustedTotalQty = 0;

    // 5. Recalculate totals based on validated quantities
    for (const id in cart.items) {
      const item = cart.items[id];
      const parsedQty = parseInt(newQtys[id], 10);
      const qty = Number.isInteger(parsedQty) && parsedQty > 0 ? Math.min(parsedQty, 100) : Math.max(1, parseInt(item.qty, 10) || 1);
      item.qty = qty;
      item.price = item.item.price * qty;
      adjustedTotalPrice += item.price;
      adjustedTotalQty += qty;
    }

    cart.totalQty = adjustedTotalQty;
    cart.totalPrice = adjustedTotalPrice;

    const cleanNumero = getCleanUserData.cleanPhoneNumber(numero);
    if (!firstName || !lastName || !address || !city || !commune || !cleanNumero || !paymentMethod) {
      releaseLock();
      await new Promise(r => req.session.save(r));
      req.flash('error', 'Please fill in all required checkout fields.');
      return res.redirect('/checkout');
    }

    // Server-side shipping calculation
    const { fee: shipping, delay: computedDelay } = calculateShipping(city, adjustedTotalPrice);
    const finalTotal = adjustedTotalPrice + shipping;

    // Meta event
    const initiateCheckoutId = generateEventId();
    const userData = getCleanUserData(req);

    // ---------- COD ----------
    if (paymentMethod === 'cod') {
      try {
        const order = new ProductOrder({
          user: req.session.user?._id || null,
          guest: {
            firstName,
            lastName,
            numero: cleanNumero,
            address,
            city,
            commune
          },
          cart: {
            items: Object.values(cart.items).map(item => ({
              product: item.item._id,
              name: item.item.name,
              price: item.item.price,
              image: item.item.image,
              qty: item.qty
            })),
            totalQty: cart.totalQty,
            totalPrice: cart.totalPrice
          },
          shippingFee: shipping,
          deliveryDelay: computedDelay,
          totalWithShipping: finalTotal,
          paymentMethod: 'cod',
          paymentStatus: 'pending',
          status: 'pending',
          metaUserData: userData || {}
        });

        await order.save();

        // COD order submitted = Lead (Purchase fires server-side on delivery,
        // see helpers/deliveryEvents.js) — non-blocking
        if (userData) {
          sendMetaCAPIEvent({
            eventName: 'Lead',
            eventId: initiateCheckoutId,
            userData,
            customData: {
              content_ids: Object.keys(cart.items),
              contents: Object.values(cart.items).map(item => ({
                id: item.item._id.toString(),
                quantity: item.qty,
                item_price: item.item.price
              })),
              value: finalTotal,
              currency: 'DZD',
              num_items: cart.totalQty
            },
            eventSourceUrl: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
            testEventCode: req.query.test_event_code || process.env.FB_TEST_EVENT_CODE
          }).catch(() => {});
        }

        const baseUrl = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
        const deliveryLink = DELIVERY_SECRET
          ? `${baseUrl}/order/deliver/${order._id}?secret=${encodeURIComponent(DELIVERY_SECRET)}`
          : `${baseUrl}/order/deliver/${order._id}`;

        await sendTelegramMessage(
          `🛒 <b>طلب جديد</b> — ${order.guest.firstName} ${order.guest.lastName}\n` +
          `📱 الهاتف: ${order.guest.numero}\n` +
          `📍 العنوان: ${order.guest.address}, ${order.guest.commune}, ${order.guest.city}\n` +
          `💰 المجموع: ${order.totalWithShipping} دج\n` +
          `🚚 التوصيل: ${order.deliveryDelay}\n` +
          `📦 الحالة: ${order.status}\n` +
          `💳 الدفع: ${order.paymentMethod === 'chargily' ? 'CIB / الذهبية' : 'الدفع عند الاستلام'}\n` +
          `🔗 رابط: ${deliveryLink}`
        );

        // Clear cart
        req.session.cart = null;

        // Store confirmation data
        req.session.confirmationData = {
          paymentMethod: 'cod',
          eventId: initiateCheckoutId,
          eventName: 'Lead',
          firstName,
          lastName,
          numero: cleanNumero,
          address,
          city,
          commune,
          cartTotal: cart.totalPrice,
          shippingFee: shipping,
          deliveryDelay: computedDelay,
          totalPrice: finalTotal,
          cartItems: Object.values(cart.items)
        };

        releaseLock();
        await new Promise(r => req.session.save(r));
        return res.redirect('/confirmation');
      } catch (error) {
        releaseLock();
        await new Promise(r => req.session.save(r));
        console.error('COD order error:', error);
        req.flash('error', 'حدث خطأ أثناء معالجة الطلب.');
        return res.redirect('/checkout');
      }
    }

    // ---------- Online Payment (Chargily) ----------
    if (paymentMethod === 'chargily') {
      if (userData) {
        sendMetaCAPIEvent({
          eventName: 'InitiateCheckout',
          eventId: initiateCheckoutId,
          userData,
          customData: {
            content_ids: Object.keys(cart.items),
            contents: Object.values(cart.items).map(item => ({
              id: item.item._id.toString(),
              quantity: item.qty,
              item_price: item.item.price
            })),
            value: finalTotal,
            currency: 'DZD',
            num_items: cart.totalQty
          },
          eventSourceUrl: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
          testEventCode: req.query.test_event_code || process.env.FB_TEST_EVENT_CODE
        }).catch(() => {});
      }

      req.session.pendingOrder = {
        cart: req.session.cart,
        firstName,
        lastName,
        address,
        city,
        commune,
        shippingFee: shipping,
        shippingDelay: computedDelay,
        finalTotal,
        rawNumero: numero,
        initiateCheckoutId,
        user: req.session.user || null,
        savedUserData: userData || {}
      };

      try {
        const baseUrl = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
        const payment = await createPayment({
          amount: Math.round(finalTotal),
          currency: 'dzd',
          success_url: `${baseUrl}/payment/success`,
          failure_url: `${baseUrl}/checkout?payment=failed`,
          metadata: { session_id: req.sessionID, event_id: initiateCheckoutId }
        });
        releaseLock();
        await new Promise(r => req.session.save(r));
        return res.redirect(payment.checkout_url);
      } catch (error) {
        releaseLock();
        await new Promise(r => req.session.save(r));
        console.error('Chargily payment creation error:', error);
        req.flash('error', 'Failed to create payment. Please try again.');
        return res.redirect('/checkout');
      }
    }

    releaseLock();
    await new Promise(r => req.session.save(r));
    req.flash('error', 'طريقة دفع غير معروفة.');
    return res.redirect('/checkout');
  } catch (unexpectedError) {
    releaseLock();
    await new Promise(r => req.session.save(r));
    console.error('Unexpected checkout error:', unexpectedError);
    req.flash('error', 'حدث خطأ أثناء معالجة الطلب.');
    return res.redirect('/checkout');
  }
});

router.get('/payment/success', async (req, res) => {
  const pendingOrder = req.session.pendingOrder;
  if (!pendingOrder) return res.redirect('/checkout');

  try {
    const checkoutId = req.query.checkout_id || req.query.payment_id || req.query.id;
    if (!checkoutId) {
      req.flash('error', 'Missing payment verification ID.');
      return res.redirect('/checkout');
    }

    const payment = await verifyPayment(checkoutId);
    const paymentStatus = String(payment?.status || payment?.data?.status || '').toLowerCase();

    if (!payment || !['paid', 'succeeded', 'success'].includes(paymentStatus)) {
      req.flash('error', 'Payment was not completed.');
      return res.redirect('/checkout');
    }

    const cleanNumero = getCleanUserData.cleanPhoneNumber(pendingOrder.rawNumero);
    const order = new ProductOrder({
      user: pendingOrder.user?._id || null,
      guest: {
        firstName: pendingOrder.firstName,
        lastName: pendingOrder.lastName,
        numero: cleanNumero,
        address: pendingOrder.address,
        city: pendingOrder.city,
        commune: pendingOrder.commune
      },
      cart: {
        items: Object.values(pendingOrder.cart.items).map(item => ({
          product: item.item._id,
          name: item.item.name,
          price: item.item.price,
          image: item.item.image,
          qty: item.qty
        })),
        totalQty: pendingOrder.cart.totalQty,
        totalPrice: pendingOrder.cart.totalPrice
      },
      shippingFee: pendingOrder.shippingFee,
      deliveryDelay: pendingOrder.shippingDelay || '',
      totalWithShipping: pendingOrder.finalTotal,
      paymentMethod: 'chargily',
      paymentStatus: 'paid',
      status: 'confirmed',
      metaUserData: pendingOrder.savedUserData || {}
    });

    await order.save();

    if (pendingOrder.savedUserData) {
      sendMetaCAPIEvent({
        eventName: 'Purchase',
        eventId: `purchase_${order._id}`,
        userData: pendingOrder.savedUserData,
        customData: {
          content_ids: Object.keys(pendingOrder.cart.items),
          contents: Object.values(pendingOrder.cart.items).map(item => ({
            id: item.item._id.toString(),
            quantity: item.qty,
            item_price: item.item.price
          })),
          value: pendingOrder.finalTotal,
          currency: 'DZD',
          num_items: pendingOrder.cart.totalQty,
          order_id: order._id.toString()
        },
        eventSourceUrl: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
        testEventCode: req.query.test_event_code || process.env.FB_TEST_EVENT_CODE
      }).catch(()=>{});
    }

    req.session.cart = null;
    req.session.pendingOrder = null;
    req.session.confirmationData = {
      paymentMethod: 'chargily',
      eventId: `purchase_${order._id}`,
      eventName: 'Purchase',
      firstName: pendingOrder.firstName,
      lastName: pendingOrder.lastName,
      numero: cleanNumero,
      address: pendingOrder.address,
      city: pendingOrder.city,
      commune: pendingOrder.commune,
      cartTotal: pendingOrder.cart.totalPrice,
      shippingFee: pendingOrder.shippingFee,
      deliveryDelay: pendingOrder.shippingDelay || '',
      totalPrice: pendingOrder.finalTotal,
      cartItems: Object.values(pendingOrder.cart.items)
    };

    return res.redirect('/confirmation');
  } catch (error) {
    console.error('Chargily success handling error:', error);
    req.flash('error', 'Payment was received, but order confirmation failed. Please contact support.');
    return res.redirect('/checkout');
  }
});
    
router.get('/confirmation', async (req, res) => {
  const data = req.session.confirmationData;
  if (!data) return res.redirect('/');

  delete req.session.confirmationData;
  res.render('confirmation', { ...data, user: req.session.user || null });
});

// Admin delivery confirmation route — FIXED FINAL (block TelegramBot preview)
router.get('/order/deliver/:orderId', async (req, res) => {
  if (!DELIVERY_SECRET || req.query.secret !== DELIVERY_SECRET) {
    return res.status(403).send('Access denied');
  }
  const ua = req.headers['user-agent'] || '';
  if (isBotRequest(req, { blockCloudIPs: true }) || /TelegramBot|facebookexternalhit|WhatsApp|TwitterBot/i.test(ua)) {
    console.log(`🤖 Preview bot blocked from deliver link: ${ua.slice(0,80)}`);
    return res.status(200).send('Link preview - order not marked as delivered. Open in browser to confirm.');
  }

  try {
    // ✅ Use ProductOrder instead of Order
    const order = await ProductOrder.findById(req.params.orderId);
    if (!order) return res.status(404).send('Order not found');

    if (order.status === 'delivered') {
      return res.send('Order already marked as delivered.');
    }

    // Manually update the status (ProductOrder doesn't have updateStatus method)
    order.status = 'delivered';
    await order.save();

    // Trigger the Purchase CAPI event
    await sendPurchaseForDeliveredCOD(order);

    res.send(`Order ${order._id} marked as delivered. Purchase event sent.`);
  } catch (err) {
    console.error('Error delivering order:', err);
    res.status(500).send('Server error');
  }
});
// Dynamic SEO sitemap (core pages + verified painters + products)
router.get('/sitemap.xml', async (req, res) => {
  try {
    const baseUrl = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
    const [painters, products] = await Promise.all([
      Painter.find({ 'verification.status': 'verified', isActive: true }).select('_id updatedAt').lean(),
      Product.find({}).select('_id createdAt').lean()
    ]);

    const staticUrls = [
      { loc: `${baseUrl}/`, priority: '1.0', changefreq: 'daily' },
      { loc: `${baseUrl}/ar`, priority: '1.0', changefreq: 'daily' },
      { loc: `${baseUrl}/painters`, priority: '0.9', changefreq: 'daily' },
      { loc: `${baseUrl}/ar/painters`, priority: '0.9', changefreq: 'daily' },
      { loc: `${baseUrl}/calculator`, priority: '0.9', changefreq: 'weekly' },
      { loc: `${baseUrl}/ar/calculator`, priority: '0.9', changefreq: 'weekly' },
      { loc: `${baseUrl}/post-job`, priority: '0.9', changefreq: 'weekly' },
      { loc: `${baseUrl}/ar/post-job`, priority: '0.9', changefreq: 'weekly' },
      { loc: `${baseUrl}/products`, priority: '0.8', changefreq: 'weekly' },
      { loc: `${baseUrl}/products/ar`, priority: '0.8', changefreq: 'weekly' },
      { loc: `${baseUrl}/auth/register-painter`, priority: '0.9', changefreq: 'monthly' }
    ];

    const wilayaUrls = wilayas.map(w => {
      const slug = String(w.name || '')
        .toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '');
      return {
        loc: `${baseUrl}/painters/wilaya/${slug}`,
        priority: '0.8',
        changefreq: 'weekly'
      };
    });

    const dynamicUrls = [
      ...wilayaUrls,
      ...painters.map(p => ({
        loc: `${baseUrl}/painters/${p._id}`,
        lastmod: p.updatedAt ? new Date(p.updatedAt).toISOString().split('T')[0] : undefined,
        priority: '0.8',
        changefreq: 'weekly'
      })),
      ...products.map(p => ({
        loc: `${baseUrl}/products/${p._id}`,
        lastmod: p.createdAt ? new Date(p.createdAt).toISOString().split('T')[0] : undefined,
        priority: '0.7',
        changefreq: 'weekly'
      }))
    ];

    const urls = [...staticUrls, ...dynamicUrls];
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
      urls.map(u =>
        `  <url>\n` +
        `    <loc>${u.loc}</loc>\n` +
        (u.lastmod ? `    <lastmod>${u.lastmod}</lastmod>\n` : '') +
        `    <changefreq>${u.changefreq}</changefreq>\n` +
        `    <priority>${u.priority}</priority>\n` +
        `  </url>`
      ).join('\n') +
      `\n</urlset>`;

    res.header('Content-Type', 'application/xml');
    res.send(xml);
  } catch (err) {
    console.error('Sitemap error:', err);
    res.status(500).send('Error generating sitemap');
  }
});

module.exports = router;
    


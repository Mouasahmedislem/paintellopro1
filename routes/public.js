// routes/public.js - For public access without login
const express = require('express');
const router = express.Router();
const sendMetaCAPIEvent = require('../services/metaCapi');
const getCleanUserData = require('../utils/userData');
function generateEventId() { return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) { const r = Math.random() * 16 | 0, v = c == 'x' ? r : (r & 0x3 | 0x8); return v.toString(16); }); }
const Painter = require('../models/Painter');
const Order = require('../models/Order');
const Product = require('../models/Product');
const Review = require('../models/Review');
const JobRequest = require('../models/JobRequest');
const wilayas = require('../utils/wilayas');
const { sendTelegramMessage } = require('../helpers/telegram');

// Speed-to-lead: notify the team instantly (Telegram) on every new lead.
// User-supplied values are HTML-escaped (parse_mode: HTML).
function escapeTelegram(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function waLink(phone) {
  let d = String(phone || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('0')) d = '213' + d.replace(/^0+/, '');
  else if (d.length === 9 && /^[567]/.test(d)) d = '213' + d;
  return d ? `https://wa.me/${d}` : '';
}

function slugifyWilaya(name) {
  return String(name || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
}

const wilayasWithSlug = wilayas.map(w => ({ ...w, slug: slugifyWilaya(w.name) }));

// ==================== ARABIC PAINT CALCULATOR & POST A JOB ====================
router.get('/ar/calculator', async (req, res) => {
  try {
    const [products, rateAgg] = await Promise.all([
      Product.find({}).sort({ featured: -1, createdAt: -1 }).limit(4).lean(),
      Painter.aggregate([
        { $match: { 'verification.status': 'verified', pricePerSqm: { $gt: 0 } } },
        { $group: { _id: null, avg: { $avg: '$pricePerSqm' } } }
      ])
    ]);
    const avgRate = rateAgg[0]?.avg ? Math.round(rateAgg[0].avg / 50) * 50 : 500;
    res.render('ar/calculator', {
      title: 'حاسبة الصباغة - بينتيلو برو',
      products,
      wilayas,
      avgRate,
      user: req.session.user || null,
      sessionPainter: req.session.painter || null
    });
  } catch (err) {
    console.error('Arabic calculator error:', err);
    res.render('ar/calculator', {
      title: 'حاسبة الصباغة - بينتيلو برو',
      products: [],
      wilayas,
      avgRate: 500,
      user: req.session.user || null,
      sessionPainter: req.session.painter || null
    });
  }
});

router.get('/ar/post-job', (req, res) => {
  res.render('ar/post-job', {
    title: 'انشر طلبك واحصل على 3 عروض أسعار - بينتيلو برو',
    wilayas,
    prefill: {
      wilaya: req.query.wilaya || '',
      area: req.query.area || ''
    },
    user: req.session.user || null,
    sessionPainter: req.session.painter || null
  });
});

// ==================== INTERACTIVE PAINT CALCULATOR ====================
router.get('/calculator', async (req, res) => {
  try {
    const [products, rateAgg] = await Promise.all([
      Product.find({}).sort({ featured: -1, createdAt: -1 }).limit(4).lean(),
      Painter.aggregate([
        { $match: { 'verification.status': 'verified', pricePerSqm: { $gt: 0 } } },
        { $group: { _id: null, avg: { $avg: '$pricePerSqm' } } }
      ])
    ]);
    const avgRate = rateAgg[0]?.avg ? Math.round(rateAgg[0].avg / 50) * 50 : 500;

    res.render('public/calculator', {
      title: 'Paint Calculator - Paintello Pro',
      products,
      wilayas,
      avgRate,
      user: req.session.user || null,
      sessionPainter: req.session.painter || null
    });
  } catch (err) {
    console.error('Calculator error:', err);
    res.render('public/calculator', {
      title: 'Paint Calculator - Paintello Pro',
      products: [],
      wilayas,
      avgRate: 500,
      user: req.session.user || null,
      sessionPainter: req.session.painter || null
    });
  }
});

// ==================== POST A JOB -> GET 3 QUOTES ====================
router.get('/post-job', (req, res) => {
  res.render('public/post-job', {
    title: 'Post a Painting Job - Paintello Pro',
    wilayas,
    prefill: {
      wilaya: req.query.wilaya || '',
      area: req.query.area || ''
    },
    user: req.session.user || null,
    sessionPainter: req.session.painter || null
  });
});

router.post('/post-job', async (req, res) => {
  try {
    const {
      clientName, clientPhone, clientEmail, wilaya, address,
      serviceType, area, hasPaint, preferredDate, description
    } = req.body;

    const parsedArea = parseInt(area, 10);
    if (!clientName || !clientPhone || !wilaya || !description || isNaN(parsedArea) || parsedArea < 1) {
      req.flash('error', 'Please fill in all required fields with a valid area.');
      return res.redirect('/post-job');
    }

    // Match up to 3 top verified painters in the same wilaya
    const matchedPainters = await Painter.find({
      'verification.status': 'verified',
      isActive: true,
      'location.wilaya': wilaya
    })
      .sort({ rating: -1, completedJobs: -1 })
      .limit(3)
      .select('name phone pricePerSqm rating experience completedJobs location profilePicture verification')
      .lean();

    const job = new JobRequest({
      clientName,
      clientPhone,
      clientEmail: clientEmail || '',
      wilaya,
      address: address || '',
      serviceType: ['interior', 'exterior', 'commercial', 'residential'].includes(serviceType) ? serviceType : 'interior',
      area: parsedArea,
      hasPaint: ['yes', 'no', 'unsure'].includes(hasPaint) ? hasPaint : 'unsure',
      preferredDate: preferredDate ? new Date(preferredDate) : undefined,
      description,
      matchedPainters: matchedPainters.map(p => p._id),
      status: matchedPainters.length ? 'matched' : 'open'
    });

    await job.save();

    // Instant admin alert so the lead is contacted within minutes (speed-to-lead).
    const wa = waLink(clientPhone);
    sendTelegramMessage(
      `🎨 <b>New post-job lead</b>\n` +
      `👤 ${escapeTelegram(clientName)} — <a href="${wa}">${escapeTelegram(clientPhone)}</a>\n` +
      `📍 ${escapeTelegram(wilaya)} · ${parsedArea} m² · ${escapeTelegram(job.serviceType)}\n` +
      `🧑‍🎨 Matched: ${matchedPainters.length ? matchedPainters.map(p => escapeTelegram(p.name)).join(', ') : 'none yet'}\n` +
      `📝 ${escapeTelegram(String(description).slice(0, 300))}`
    ).catch(() => {});

    res.render('public/post-job-success', {
      title: 'Matched Painters - Paintello Pro',
      job,
      matchedPainters,
      user: req.session.user || null,
      sessionPainter: req.session.painter || null
    });
  } catch (err) {
    console.error('Post-job error:', err);
    req.flash('error', 'Could not submit your job request. Please try again.');
    res.redirect('/post-job');
  }
});

// ==================== PROGRAMMATIC WILAYA SEO LANDING PAGES ====================
router.get('/painters/wilaya/:slug', async (req, res) => {
  try {
    const wilaya = wilayasWithSlug.find(w => w.slug === req.params.slug);
    if (!wilaya) {
      return res.status(404).render('error', {
        title: 'Wilaya Not Found',
        message: 'The requested wilaya page does not exist.',
        user: req.session.user || null,
        sessionPainter: req.session.painter || null
      });
    }

    const painters = await Painter.find({
      'verification.status': 'verified',
      isActive: true,
      'location.wilaya': wilaya.name
    })
      .sort({ rating: -1, completedJobs: -1 })
      .select('name experience pricePerSqm specialization rating completedJobs profilePicture location verification availability')
      .lean();

    const priced = painters.filter(p => p.pricePerSqm > 0);
    const avgPrice = priced.length
      ? Math.round(priced.reduce((sum, p) => sum + p.pricePerSqm, 0) / priced.length)
      : 500;

    res.render('public/wilaya-painters', {
      title: `Verified Painters in ${wilaya.name} - Paintello Pro`,
      wilaya,
      painters,
      avgPrice,
      allWilayas: wilayasWithSlug,
      user: req.session.user || null,
      sessionPainter: req.session.painter || null
    });
  } catch (err) {
    console.error('Wilaya landing error:', err);
    res.redirect('/painters');
  }
});


// Public painter search page
router.get('/painters', async (req, res) => {
  try {
    const { wilaya, specialization, minRating, minPrice, maxPrice, priceRange, search, minExperience, availability, sort = 'rating' } = req.query;
    
    // Build query - only show verified and active painters
    let query = { 
      'verification.status': 'verified',
      'isActive': true
    };

    // Text search across name, wilaya, specialization, businessName
    if (search && search.trim()) {
      const escaped = search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      query.$or = [
        { name: regex },
        { businessName: regex },
        { 'location.wilaya': regex },
        { specialization: regex }
      ];
    }

    // Apply filters
    if (wilaya && wilaya !== 'all') {
      query['location.wilaya'] = wilaya;
    }

    if (specialization && specialization !== 'all') {
      query['specialization'] = Array.isArray(specialization) ? { $in: specialization } : specialization;
    }

    if (minRating) {
      query['rating'] = { $gte: parseFloat(minRating) };
    }

    // Price filtering: supports minPrice/maxPrice or priceRange ("0-500", "500-1000", "1500+")
    let resolvedMin = minPrice ? parseInt(minPrice, 10) : null;
    let resolvedMax = maxPrice ? parseInt(maxPrice, 10) : null;
    if (priceRange) {
      if (priceRange === '1500+') {
        resolvedMin = 1500;
      } else if (priceRange.includes('-')) {
        const [lo, hi] = priceRange.split('-').map(v => parseInt(v, 10));
        if (!isNaN(lo)) resolvedMin = lo;
        if (!isNaN(hi)) resolvedMax = hi;
      }
    }
    if ((resolvedMin !== null && !isNaN(resolvedMin)) || (resolvedMax !== null && !isNaN(resolvedMax))) {
      query['pricePerSqm'] = {};
      if (resolvedMin !== null && !isNaN(resolvedMin)) query['pricePerSqm'].$gte = resolvedMin;
      if (resolvedMax !== null && !isNaN(resolvedMax)) query['pricePerSqm'].$lte = resolvedMax;
    }

    if (minExperience) {
      query['experience'] = { $gte: parseInt(minExperience) };
    }

    if (availability === 'true') {
      query['availability'] = 'available';
    }

    // Build sort object
    let sortOptions = {};
    switch (sort) {
      case 'rating':
        sortOptions = { rating: -1, completedJobs: -1 };
        break;
      case 'experience':
        sortOptions = { experience: -1, rating: -1 };
        break;
      case 'price_low':
        sortOptions = { pricePerSqm: 1 };
        break;
      case 'price_high':
        sortOptions = { pricePerSqm: -1 };
        break;
      default:
        sortOptions = { rating: -1 };
    }

    const painters = await Painter.find(query)
      .select('name experience pricePerSqm specialization rating completedJobs profilePicture location portfolio verification availability')
      .sort(sortOptions);

    // Real published-review counts per painter (displayed next to the rating)
    const reviewAgg = painters.length
      ? await Review.aggregate([
          { $match: { painter: { $in: painters.map(p => p._id) }, status: 'published' } },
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

      // If any filter is present, send Search
      if (wilaya || specialization || minRating || maxPrice || minExperience) {
        const searchString = [wilaya, specialization, minRating].filter(Boolean).join(' ');
        await sendMetaCAPIEvent({
          eventName: 'Search',
          eventId: generateEventId(), // separate ID
          userData,
          customData: {
            search_string: searchString,
            content_category: 'painter_search',
          },
          eventSourceUrl: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
          testEventCode: req.query.test_event_code || process.env.FB_TEST_EVENT_CODE,
        });
      }
    }

    res.render('public/painters', {
      title: 'Find Painters',
      painters,
      reviewCounts,
      wilayas,
      query: req.query,
      user: req.session.user || null,
      painter: req.session.painter || null,
      metaEventIdPageView: pageViewId,
    });
  } catch (error) {
    console.error('Public painters search error:', error);
    res.render('public/painters', {
      title: 'Find Painters - Paintello Pro',
      painters: [],
      reviewCounts: {},
      wilayas: wilayas,
      query: {},
      error: 'Error loading painters'
    });
  }
});

// Public painter profile page
// Public painter profile page - UPDATED VERSION
// ---------- PAINTER PROFILE ----------
router.get('/painters/:id', async (req, res) => {
  try {
    if (!req.params.id || req.params.id.length !== 24) {
      return res.status(404).render('error', {
        title: 'Painter Not Found',
        message: 'Invalid painter ID format.',
        user: req.session.user || null,
        sessionPainter: req.session.painter || null,
        painter: null,
      });
    }

    const painter = await Painter.findById(req.params.id)
      .select('name experience pricePerSqm specialization rating completedJobs profilePicture location portfolio bio verification availability teamSize businessName');

    if (!painter) {
      return res.status(404).render('error', {
        title: 'Painter Not Found',
        message: 'The painter you are looking for does not exist.',
        user: req.session.user || null,
        sessionPainter: req.session.painter || null,
        painter: null,
      });
    }

    const userData = getCleanUserData(req);
    const pageViewId = generateEventId();
    const viewContentId = generateEventId();

    if (userData) {
      await sendMetaCAPIEvent({
        eventName: 'PageView',
        eventId: pageViewId,
        userData,
        eventSourceUrl: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
        testEventCode: req.query.test_event_code || process.env.FB_TEST_EVENT_CODE,
      });
      await sendMetaCAPIEvent({
        eventName: 'ViewContent',
        eventId: viewContentId,
        userData,
        customData: {
          content_name: painter.name,
          content_ids: [painter._id.toString()],
          content_type: 'painter_profile',
          value: painter.pricePerSqm || 0,
          currency: 'DZD',
          specialization: painter.specialization?.join(', ') || '',
          wilaya: painter.location?.wilaya || '',
        },
        eventSourceUrl: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
        testEventCode: req.query.test_event_code || process.env.FB_TEST_EVENT_CODE,
      });
    }

    // recent jobs & verified reviews
    const [recentJobs, reviews] = await Promise.all([
      Order.find({ painter: painter._id, status: 'completed' })
        .sort({ completedAt: -1 })
        .limit(5)
        .select('serviceType budget completedAt')
        .populate('client', 'name'),
      Review.find({ painter: painter._id, status: 'published' })
        .sort({ createdAt: -1 })
        .limit(20)
        .lean()
    ]);

    res.render('public/painter-profile', {
      title: `${painter.name} - Professional Painter - Paintello Pro`,
      painter: painter,                          // database painter
      recentJobs,
      reviews,
      user: req.session.user || null,
      sessionPainter: req.session.painter || null,
      metaEventIdPageView: pageViewId,
      metaEventIdView: viewContentId,
      isVerified: painter.verification.status === 'verified',
      isActive: painter.isActive,
    });
  } catch (error) {
    console.error('Profile error:', error);
    if (error.name === 'CastError') {
      return res.status(404).render('error', {
        title: 'Invalid Painter ID',
        message: 'The painter ID format is invalid.',
        user: req.session.user || null,
        sessionPainter: req.session.painter || null,
        painter: null,
      });
    }
    res.status(500).render('error', {
      title: 'Error',
      message: 'An error occurred while loading the painter profile.',
      user: req.session.user || null,
      sessionPainter: req.session.painter || null,
      painter: null,
    });
  }
});

// ---------- GUEST ORDER FORM (GET) ----------
router.get('/painters/:id/order', async (req, res) => {
  try {
    const painter = await Painter.findById(req.params.id)
      .select('name pricePerSqm specialization location profilePicture experience rating verification isActive availability');

    if (!painter) {
      req.flash('error', 'Painter not found');
      return res.redirect('/painters');
    }

    // Check availability
    if (painter.verification.status !== 'verified' || !painter.isActive) {
      req.flash('warning', 'This painter cannot accept orders right now.');
      return res.redirect(`/painters/${painter._id}`);
    }

    const userData = getCleanUserData(req);
    const pageViewId = generateEventId();
    const initiateCheckoutId = generateEventId();

    if (userData) {
      await sendMetaCAPIEvent({
        eventName: 'PageView',
        eventId: pageViewId,
        userData,
        eventSourceUrl: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
        testEventCode: req.query.test_event_code || process.env.FB_TEST_EVENT_CODE,
      });
      await sendMetaCAPIEvent({
        eventName: 'InitiateCheckout',
        eventId: initiateCheckoutId,
        userData,
        customData: {
          content_name: `Hire ${painter.name}`,
          content_ids: [painter._id.toString()],
          content_type: 'painter_hire',
          value: painter.pricePerSqm || 0,
          currency: 'DZD',
          wilaya: painter.location?.wilaya || '',
        },
        eventSourceUrl: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
        testEventCode: req.query.test_event_code || process.env.FB_TEST_EVENT_CODE,
      });
    }

    res.render('public/guest-order', {
      title: `Hire ${painter.name} - Paintello Pro`,
      painter: painter,                          // database painter
      wilayas,
      user: req.session.user || null,
      sessionPainter: req.session.painter || null,
      metaEventIdPageView: pageViewId,
      metaEventIdInitiateCheckout: initiateCheckoutId,
    });
  } catch (error) {
    console.error('Guest order page error:', error);
    req.flash('error', 'Error loading order page');
    res.redirect('/painters');
  }
});

// ---------- GUEST ORDER SUBMISSION (POST) ----------
router.post('/painters/:id/order', async (req, res) => {
  try {
    const {
      clientName, clientEmail, clientPhone, wilaya, address,
      serviceType, roomSize, budget, description, preferredDate
    } = req.body;

    // ---- validation ----
    if (!clientName || !clientEmail || !clientPhone || !serviceType || !roomSize || !wilaya || !address || !description) {
      req.flash('error', 'Please fill all required fields');
      return res.redirect(`/painters/${req.params.id}/order`);
    }
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(clientEmail)) {
      req.flash('error', 'Please enter a valid email address');
      return res.redirect(`/painters/${req.params.id}/order`);
    }
    const area = parseInt(roomSize);
    if (isNaN(area) || area < 1) {
      req.flash('error', 'Please enter a valid room size');
      return res.redirect(`/painters/${req.params.id}/order`);
    }

    const painter = await Painter.findById(req.params.id);
    if (!painter || painter.verification.status !== 'verified') {
      req.flash('error', 'Painter not available');
      return res.redirect('/painters');
    }

    const totalAmount = parseInt(budget) || painter.pricePerSqm * area;
    const commission = Math.round(totalAmount * 0.10);

    const newOrder = new Order({
      guestClient: { name: clientName, email: clientEmail, phone: clientPhone },
      painter: painter._id,
      serviceType,
      wilaya,
      address,
      area,
      description,
      budget: totalAmount,
      totalAmount,
      commission,
      preferredDate: preferredDate ? new Date(preferredDate) : undefined,
      source: 'guest'
    });

    await newOrder.save();

    // ---- CAPI Lead ----
    const userData = getCleanUserData(req);
    if (userData) {
      await sendMetaCAPIEvent({
        eventName: 'Lead',
        eventId: generateEventId(),
        userData,
        customData: {
          content_name: `Order for ${painter.name}`,
          content_ids: [painter._id.toString()],
          content_type: 'painter_hire',
          value: totalAmount,
          currency: 'DZD',
          service_type: serviceType,
          wilaya: wilaya,
        },
        eventSourceUrl: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
        testEventCode: req.query.test_event_code || process.env.FB_TEST_EVENT_CODE,
      });
    }

    // Instant admin alert (speed-to-lead) — painter orders were previously silent.
    const waOrder = waLink(clientPhone);
    sendTelegramMessage(
      `🛠️ <b>New quote request</b>\n` +
      `👤 ${escapeTelegram(clientName)} — <a href="${waOrder}">${escapeTelegram(clientPhone)}</a>\n` +
      `🧑‍🎨 Painter: ${escapeTelegram(painter.name)} (${escapeTelegram(wilaya)})\n` +
      `📐 ${area} m² · ${escapeTelegram(serviceType)} · Budget est. ${totalAmount} DZD\n` +
      `📝 ${escapeTelegram(String(description || '').slice(0, 300))}`
    ).catch(() => {});

    console.log(`✅ Guest order created for painter ${painter.name} by ${clientName}`);
    req.flash('success', `Your order has been submitted successfully! ${painter.name} will contact you soon.`);
    res.redirect('/painters');

  } catch (error) {
    console.error('Guest order creation error:', error);
    req.flash('error', 'Error creating order: ' + error.message);
    res.redirect(`/painters/${req.params.id}/order`);
  }
});



// ---------- SUBMIT VERIFIED REVIEW ----------
router.post('/painters/:id/reviews', async (req, res) => {
  try {
    const painter = await Painter.findById(req.params.id);
    if (!painter) {
      req.flash('error', 'Painter not found.');
      return res.redirect('/painters');
    }

    const clientName = String(req.body.clientName || '').trim();
    const comment = String(req.body.comment || '').trim();
    const rating = Math.min(5, Math.max(1, parseInt(req.body.rating, 10) || 5));

    if (!clientName || !comment) {
      req.flash('error', 'Please enter your name and review comment.');
      return res.redirect(`/painters/${painter._id}#reviews`);
    }

    await Review.create({
      painter: painter._id,
      clientName,
      rating,
      qualityRating: Math.min(5, Math.max(1, parseInt(req.body.qualityRating, 10) || rating)),
      cleanlinessRating: Math.min(5, Math.max(1, parseInt(req.body.cleanlinessRating, 10) || rating)),
      punctualityRating: Math.min(5, Math.max(1, parseInt(req.body.punctualityRating, 10) || rating)),
      comment,
      verified: true,
      status: 'published'
    });

    await Review.recomputePainterRating(painter._id);
    req.flash('success', 'Thank you! Your review has been published.');
    res.redirect(`/painters/${painter._id}`);
  } catch (err) {
    console.error('Review submission error:', err);
    req.flash('error', 'Could not submit your review.');
    res.redirect(`/painters/${req.params.id}`);
  }
});

// Privacy & Terms (footer legal pages)
router.get('/privacy', (req, res) => {
  res.render('privacy', {
    title: 'Privacy Policy - Paintello Pro',
    user: req.session.user || null,
    sessionPainter: req.session.painter || null
  });
});

router.get('/terms', (req, res) => {
  res.render('terms', {
    title: 'Terms of Service - Paintello Pro',
    user: req.session.user || null,
    sessionPainter: req.session.painter || null
  });
});

module.exports = router;

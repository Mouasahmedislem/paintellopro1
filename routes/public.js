// routes/public.js - Public routes (Arabic-only; legacy English GET URLs redirect)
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
const Quote = require('../models/Quote');
const User = require('../models/user');
const ProductOrder = require('../models/ProductOrder');
const wilayas = require('../utils/wilayas');
const { sendTelegramMessage } = require('../helpers/telegram');
const { notifyPainter, generateTrackingToken } = require('../utils/notifications');

// Build a tolerant regex that matches a phone number's last 9 digits even if the
// stored string contains spaces, dashes or a +213 / 0 prefix.
function phoneRegex(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  const local = digits.slice(-9);
  if (local.length < 8) return null;
  return new RegExp(local.split('').join('[^0-9]*') + '$');
}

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

// PageView CAPI helper (non-blocking) shared by public pages
async function trackPageView(req, eventName = 'PageView', extra = {}) {
  const userData = getCleanUserData(req);
  const eventId = generateEventId();
  if (userData) {
    sendMetaCAPIEvent({
      eventName,
      eventId,
      userData,
      customData: extra.customData || undefined,
      eventSourceUrl: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
      testEventCode: req.query.test_event_code || process.env.FB_TEST_EVENT_CODE,
    }).catch(() => {});
  }
  return eventId;
}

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

// ==================== LEGACY ENGLISH URLS -> ARABIC ====================
router.get('/calculator', (req, res) => res.redirect(301, '/ar/calculator'));
router.get('/post-job', (req, res) => res.redirect(301, '/ar/post-job'));

// ==================== POST A JOB -> GET 3 QUOTES (shared form handler) ====================
router.post('/post-job', async (req, res) => {
  try {
    const {
      clientName, clientPhone, clientEmail, wilaya, address,
      serviceType, area, hasPaint, preferredDate, description
    } = req.body;

    const parsedArea = parseInt(area, 10);
    if (!clientName || !clientPhone || !wilaya || !description || isNaN(parsedArea) || parsedArea < 1) {
      req.flash('error', 'يرجى ملء جميع الحقول المطلوبة مع إدخال مساحة صحيحة.');
      return res.redirect('/ar/post-job');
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
      status: matchedPainters.length ? 'matched' : 'open',
      trackingToken: generateTrackingToken()
    });

    await job.save();

    // In-app notifications for the matched painters (fire-and-forget)
    const serviceLabelAr = ({ interior: 'دهان داخلي', exterior: 'دهان خارجي', commercial: 'تجاري', residential: 'سكني' })[job.serviceType] || job.serviceType;
    matchedPainters.forEach(p => {
      notifyPainter(p._id, {
        type: 'lead',
        title: 'فرصة عمل جديدة في ولايتك',
        body: `${clientName} • ${job.area} م² • ${serviceLabelAr} • ${wilaya}`,
        link: `/painter/leads/${job._id}`,
        meta: { jobId: String(job._id) }
      });
    });

    // Instant admin alert so the lead is contacted within minutes (speed-to-lead).
    const wa = waLink(clientPhone);
    sendTelegramMessage(
      `🎨 <b>طلب صباغة جديد</b>\n` +
      `👤 ${escapeTelegram(clientName)} — <a href="${wa}">${escapeTelegram(clientPhone)}</a>\n` +
      `📍 ${escapeTelegram(wilaya)} · ${parsedArea} م² · ${escapeTelegram(job.serviceType)}\n` +
      `🧑‍🎨 الدهانون المطابقون: ${matchedPainters.length ? matchedPainters.map(p => escapeTelegram(p.name)).join('، ') : 'لا يوجد بعد'}\n` +
      `📝 ${escapeTelegram(String(description).slice(0, 300))}`
    ).catch(() => {});

    res.render('public/post-job-success', {
      title: 'أفضل الدهانين المطابقين لطلبك - بينتيلو برو',
      job,
      matchedPainters,
      trackingUrl: `/ar/job/${job.trackingToken}`,
      user: req.session.user || null,
      sessionPainter: req.session.painter || null
    });
  } catch (err) {
    console.error('Post-job error:', err);
    req.flash('error', 'تعذر إرسال طلبك. يرجى المحاولة مرة أخرى.');
    res.redirect('/ar/post-job');
  }
});

// ==================== PROGRAMMATIC WILAYA SEO LANDING PAGES -> Arabic search ====================
router.get('/painters/wilaya/:slug', (req, res) => {
  const wilaya = wilayasWithSlug.find(w => w.slug === req.params.slug);
  if (!wilaya) return res.redirect(301, '/ar/painters');
  return res.redirect(301, `/ar/painters?wilaya=${encodeURIComponent(wilaya.name)}`);
});

// Legacy public painter search -> Arabic search (preserve filters)
router.get('/painters', (req, res) => {
  const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
  return res.redirect(301, `/ar/painters${qs}`);
});

// Legacy public painter profile -> Arabic profile
router.get('/painters/:id', (req, res) => {
  return res.redirect(301, `/ar/painters/${encodeURIComponent(req.params.id)}`);
});

// ---------- GUEST ORDER FORM (GET) ----------
// Canonical Arabic URL: /ar/painters/:id/order. Legacy /painters/:id/order redirects there.
router.get('/painters/:id/order', (req, res) => {
  return res.redirect(301, `/ar/painters/${encodeURIComponent(req.params.id)}/order`);
});

const renderGuestOrder = async (req, res) => {
  try {
    const painter = await Painter.findById(req.params.id)
      .select('name pricePerSqm specialization location profilePicture experience rating verification isActive availability');

    if (!painter) {
      req.flash('error', 'الدهان غير موجود');
      return res.redirect('/ar/painters');
    }

    // Check availability
    if (painter.verification.status !== 'verified' || !painter.isActive) {
      req.flash('warning', 'هذا الدهان لا يستقبل طلبات حالياً.');
      return res.redirect(`/ar/painters/${painter._id}`);
    }

    const userData = getCleanUserData(req);
    const pageViewId = generateEventId();
    const initiateCheckoutId = generateEventId();

    if (userData) {
      sendMetaCAPIEvent({
        eventName: 'PageView',
        eventId: pageViewId,
        userData,
        eventSourceUrl: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
        testEventCode: req.query.test_event_code || process.env.FB_TEST_EVENT_CODE,
      }).catch(() => {});
      sendMetaCAPIEvent({
        eventName: 'InitiateCheckout',
        eventId: initiateCheckoutId,
        userData,
        customData: {
          content_name: `توظيف ${painter.name}`,
          content_ids: [painter._id.toString()],
          content_type: 'painter_hire',
          value: painter.pricePerSqm || 0,
          currency: 'DZD',
          wilaya: painter.location?.wilaya || '',
        },
        eventSourceUrl: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
        testEventCode: req.query.test_event_code || process.env.FB_TEST_EVENT_CODE,
      }).catch(() => {});
    }

    res.render('public/guest-order', {
      title: `اطلب عرض سعر من ${painter.name} - بينتيلو برو`,
      painter: painter,
      wilayas,
      user: req.session.user || null,
      sessionPainter: req.session.painter || null,
      metaEventIdPageView: pageViewId,
      metaEventIdInitiateCheckout: initiateCheckoutId,
    });
  } catch (error) {
    console.error('Guest order page error:', error);
    req.flash('error', 'حدث خطأ أثناء تحميل صفحة الطلب');
    res.redirect('/ar/painters');
  }
};
router.get('/ar/painters/:id/order', renderGuestOrder);

// ---------- GUEST ORDER SUBMISSION (POST) ----------
const submitGuestOrder = async (req, res) => {
  try {
    const {
      clientName, clientEmail, clientPhone, wilaya, address,
      serviceType, roomSize, budget, description, preferredDate
    } = req.body;

    // ---- validation ----
    if (!clientName || !clientEmail || !clientPhone || !serviceType || !roomSize || !wilaya || !address || !description) {
      req.flash('error', 'يرجى ملء جميع الحقول المطلوبة');
      return res.redirect(`/ar/painters/${req.params.id}/order`);
    }
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(clientEmail)) {
      req.flash('error', 'يرجى إدخال بريد إلكتروني صحيح');
      return res.redirect(`/ar/painters/${req.params.id}/order`);
    }
    const area = parseInt(roomSize);
    if (isNaN(area) || area < 1) {
      req.flash('error', 'يرجى إدخال مساحة صحيحة');
      return res.redirect(`/ar/painters/${req.params.id}/order`);
    }

    const painter = await Painter.findById(req.params.id);
    if (!painter || painter.verification.status !== 'verified') {
      req.flash('error', 'الدهان غير متاح حالياً');
      return res.redirect('/ar/painters');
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
      source: 'guest',
      trackingToken: generateTrackingToken(),
      events: [{
        status: 'pending',
        by: 'client',
        note: 'تم إرسال طلب عرض السعر',
        at: new Date()
      }]
    });

    await newOrder.save();

    // In-app notification for the painter (dashboard bell + notifications page)
    notifyPainter(painter._id, {
      type: 'order',
      title: 'طلب عرض سعر جديد',
      body: `${clientName} • ${area} م² • ${wilaya} • ${totalAmount} دج`,
      link: `/painter/orders/${newOrder._id}`,
      meta: { orderId: String(newOrder._id) }
    });

    // ---- CAPI Lead ----
    const userData = getCleanUserData(req);
    if (userData) {
      sendMetaCAPIEvent({
        eventName: 'Lead',
        eventId: generateEventId(),
        userData,
        customData: {
          content_name: `طلب عرض سعر من ${painter.name}`,
          content_ids: [painter._id.toString()],
          content_type: 'painter_hire',
          value: totalAmount,
          currency: 'DZD',
          service_type: serviceType,
          wilaya: wilaya,
        },
        eventSourceUrl: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
        testEventCode: req.query.test_event_code || process.env.FB_TEST_EVENT_CODE,
      }).catch(() => {});
    }

    // Instant admin alert (speed-to-lead) — painter orders were previously silent.
    const waOrder = waLink(clientPhone);
    sendTelegramMessage(
      `🛠️ <b>طلب عرض سعر جديد</b>\n` +
      `👤 ${escapeTelegram(clientName)} — <a href="${waOrder}">${escapeTelegram(clientPhone)}</a>\n` +
      `🧑‍🎨 الدهان: ${escapeTelegram(painter.name)} (${escapeTelegram(wilaya)})\n` +
      `📐 ${area} م² · ${escapeTelegram(serviceType)} · الميزانية التقديرية ${totalAmount} دج\n` +
      `📝 ${escapeTelegram(String(description || '').slice(0, 300))}`
    ).catch(() => {});

    console.log(`✅ Guest order created for painter ${painter.name} by ${clientName}`);
    req.flash('success', `تم إرسال طلبك بنجاح! سيتواصل معك ${painter.name} قريباً.`);
    res.redirect(`/ar/order/${newOrder.trackingToken}`);

  } catch (error) {
    console.error('Guest order creation error:', error);
    req.flash('error', 'تعذر إنشاء الطلب. يرجى المحاولة مرة أخرى.');
    res.redirect(`/ar/painters/${req.params.id}/order`);
  }
};
router.post('/ar/painters/:id/order', submitGuestOrder);
router.post('/painters/:id/order', submitGuestOrder);

// ---------- SUBMIT VERIFIED REVIEW ----------
const submitReview = async (req, res) => {
  try {
    const painter = await Painter.findById(req.params.id);
    if (!painter) {
      req.flash('error', 'الدهان غير موجود.');
      return res.redirect('/ar/painters');
    }

    const clientName = String(req.body.clientName || '').trim();
    const comment = String(req.body.comment || '').trim();
    const rating = Math.min(5, Math.max(1, parseInt(req.body.rating, 10) || 5));

    if (!clientName || !comment) {
      req.flash('error', 'يرجى إدخال اسمك ونص التقييم.');
      return res.redirect(`/ar/painters/${painter._id}#reviews`);
    }
    // Honeypot: real users never fill the hidden "website" field
    if (req.body.website) {
      req.flash('success', 'شكراً لك! تم نشر تقييمك.');
      return res.redirect(`/ar/painters/${painter._id}#reviews`);
    }
    // Simple anti-spam: one review per painter every 12 hours per browser session
    const rateKey = `reviewed_${painter._id}`;
    const lastReviewAt = req.session[rateKey] || 0;
    if (lastReviewAt && (Date.now() - lastReviewAt) < 12 * 60 * 60 * 1000) {
      req.flash('warning', 'لقد أرسلت تقييماً لهذا الدهان مؤخراً. شكراً لك!');
      return res.redirect(`/ar/painters/${painter._id}#reviews`);
    }

    // Review is marked "verified" only when the provided phone matches a
    // completed order with this painter (or the logged-in client has one).
    let verified = false;
    const reviewPhone = String(req.body.phone || req.body.clientPhone || '').trim();
    const phoneRx = phoneRegex(reviewPhone);
    if (phoneRx) {
      const matchedOrder = await Order.exists({
        painter: painter._id,
        status: 'completed',
        $or: [{ 'guestClient.phone': phoneRx }, { 'guestClient.phone': reviewPhone }]
      });
      verified = !!matchedOrder;
    }
    if (!verified && req.session.user && req.session.user._id) {
      const userOrder = await Order.exists({ painter: painter._id, status: 'completed', client: req.session.user._id });
      verified = !!userOrder;
    }

    await Review.create({
      painter: painter._id,
      clientName,
      rating,
      qualityRating: Math.min(5, Math.max(1, parseInt(req.body.qualityRating, 10) || rating)),
      cleanlinessRating: Math.min(5, Math.max(1, parseInt(req.body.cleanlinessRating, 10) || rating)),
      punctualityRating: Math.min(5, Math.max(1, parseInt(req.body.punctualityRating, 10) || rating)),
      comment,
      verified,
      status: 'published'
    });
    req.session[rateKey] = Date.now();

    await Review.recomputePainterRating(painter._id);
    notifyPainter(painter._id, {
      type: 'review',
      title: verified ? 'تقييم موثّق جديد' : 'تقييم جديد',
      body: `${clientName} • ${rating}/5 • ${comment.slice(0, 80)}`,
      link: '/painter/reviews'
    });
    req.flash('success', 'شكراً لك! تم نشر تقييمك.');
    res.redirect(`/ar/painters/${painter._id}#reviews`);
  } catch (err) {
    console.error('Review submission error:', err);
    req.flash('error', 'تعذر إرسال التقييم.');
    res.redirect(`/ar/painters/${req.params.id}`);
  }
};
router.post('/ar/painters/:id/reviews', submitReview);
router.post('/painters/:id/reviews', submitReview);

// Privacy & Terms (footer legal pages)
router.get('/privacy', (req, res) => {
  res.render('privacy', {
    title: 'سياسة الخصوصية - بينتيلو برو',
    user: req.session.user || null,
    sessionPainter: req.session.painter || null
  });
});

router.get('/terms', (req, res) => {
  res.render('terms', {
    title: 'شروط الخدمة - بينتيلو برو',
    user: req.session.user || null,
    sessionPainter: req.session.painter || null
  });
});

// ==================== CLIENT ORDER TRACKING (/ar/order/:token) ====================
const ORDER_STATUS_LABELS = {
  pending: 'قيد الانتظار', accepted: 'مقبول', in_progress: 'قيد التنفيذ',
  completed: 'مكتمل', cancelled: 'ملغى', scheduled: 'مجدول'
};
const JOB_SERVICE_LABELS = {
  interior: 'دهان داخلي', exterior: 'دهان خارجي / واجهات',
  residential: 'شقة أو منزل كامل', commercial: 'محل / مكتب / مشروع تجاري'
};

router.get('/ar/order/:token', async (req, res) => {
  try {
    const order = await Order.findOne({ trackingToken: req.params.token })
      .populate('painter', 'name phone profilePicture rating location specialization');
    if (!order) {
      return res.status(404).render('error', {
        title: 'الطلب غير موجود - بينتيلو برو',
        message: 'لم نعثر على طلب بهذا الرابط. تأكد من الرابط أو تواصل معنا.',
        error: {}
      });
    }
    const clientName = order.client?.name || order.guestClient?.name || 'عميل';
    const clientPhone = order.client?.phone || order.guestClient?.phone || '';
    res.render('public/order-tracking', {
      title: `تتبع الطلب #${String(order._id).slice(-6)} - بينتيلو برو`,
      order,
      clientName,
      clientPhone,
      serviceLabel: JOB_SERVICE_LABELS[order.serviceType] || order.serviceType,
      statusLabels: ORDER_STATUS_LABELS,
      waPhone: waLink(order.painter?.phone)
    });
  } catch (err) {
    console.error('Order tracking error:', err);
    res.status(500).render('error', { title: 'خطأ في الخادم', message: 'تعذر تحميل الطلب.', error: {} });
  }
});

router.post('/ar/order/:token/cancel', async (req, res) => {
  try {
    const order = await Order.findOne({ trackingToken: req.params.token });
    if (!order) {
      req.flash('error', 'الطلب غير موجود');
      return res.redirect('/ar');
    }
    if (order.status !== 'pending') {
      req.flash('warning', 'لا يمكن إلغاء الطلب بعد قبوله. تواصل مع الدهان.');
      return res.redirect(`/ar/order/${order.trackingToken}`);
    }
    order.status = 'cancelled';
    order.cancelReason = 'ألغى العميل الطلب';
    order.cancelledAt = new Date();
    if (!Array.isArray(order.events)) order.events = [];
    order.events.push({ status: 'cancelled', by: 'client', note: 'ألغى العميل الطلب', at: new Date() });
    await order.save();
    notifyPainter(order.painter, {
      type: 'order',
      title: 'تم إلغاء طلب',
      body: `ألغى العميل الطلب رقم ${String(order._id).slice(-6)}.`,
      link: `/painter/orders/${order._id}`
    });
    req.flash('success', 'تم إلغاء الطلب.');
    res.redirect(`/ar/order/${order.trackingToken}`);
  } catch (err) {
    console.error('Order cancel error:', err);
    req.flash('error', 'تعذر إلغاء الطلب');
    res.redirect('/ar');
  }
});

// ==================== 3-QUOTE JOB TRACKING (/ar/job/:token) ====================
router.get('/ar/job/:token', async (req, res) => {
  try {
    const job = await JobRequest.findOne({ trackingToken: req.params.token }).lean();
    if (!job) {
      return res.status(404).render('error', {
        title: 'الطلب غير موجود - بينتيلو برو',
        message: 'لم نعثر على طلب بهذا الرابط. تأكد من الرابط أو تواصل معنا.',
        error: {}
      });
    }
    const quotes = await Quote.find({ job: job._id })
      .populate('painter', 'name rating completedJobs experience profilePicture pricePerSqm location specialization')
      .sort({ createdAt: -1 }).lean();
    res.render('public/job-tracking', {
      title: `عروض طلبك #${String(job._id).slice(-6)} - بينتيلو برو`,
      job,
      quotes,
      serviceLabel: JOB_SERVICE_LABELS[job.serviceType] || job.serviceType
    });
  } catch (err) {
    console.error('Job tracking error:', err);
    res.status(500).render('error', { title: 'خطأ في الخادم', message: 'تعذر تحميل الطلب.', error: {} });
  }
});

router.post('/ar/job/:token/quotes/:quoteId/accept', async (req, res) => {
  try {
    const job = await JobRequest.findOne({ trackingToken: req.params.token });
    if (!job) {
      req.flash('error', 'الطلب غير موجود');
      return res.redirect('/ar');
    }
    if (job.selectedQuote) {
      req.flash('info', 'تم اختيار عرض مسبقاً لهذا الطلب.');
      return res.redirect(`/ar/job/${job.trackingToken}`);
    }
    if (job.status === 'closed') {
      req.flash('info', 'هذا الطلب مغلق.');
      return res.redirect(`/ar/job/${job.trackingToken}`);
    }
    const quote = await Quote.findOne({ _id: req.params.quoteId, job: job._id, status: 'pending' });
    if (!quote) {
      req.flash('error', 'عرض السعر غير متاح.');
      return res.redirect(`/ar/job/${job.trackingToken}`);
    }
    const painter = await Painter.findById(quote.painter);
    if (!painter || painter.verification?.status !== 'verified' || !painter.isActive) {
      req.flash('error', 'هذا الدهان غير متاح حالياً.');
      return res.redirect(`/ar/job/${job.trackingToken}`);
    }

    const totalAmount = Number(quote.price) || 0;
    const commission = Math.round(totalAmount * 0.10);
    const order = new Order({
      guestClient: {
        name: job.clientName,
        email: job.clientEmail || 'client@paintello.dz',
        phone: job.clientPhone
      },
      painter: painter._id,
      serviceType: job.serviceType,
      wilaya: job.wilaya,
      address: job.address || job.wilaya,
      area: job.area,
      description: job.description,
      budget: totalAmount,
      totalAmount,
      commission,
      preferredDate: job.preferredDate,
      source: 'guest',
      trackingToken: generateTrackingToken(),
      events: [{
        status: 'pending',
        by: 'client',
        note: `تم قبول عرض السعر من ${painter.name} وإنشاء الطلب`,
        at: new Date()
      }]
    });
    await order.save();

    quote.status = 'accepted';
    await quote.save();
    await Quote.updateMany(
      { job: job._id, _id: { $ne: quote._id }, status: 'pending' },
      { $set: { status: 'rejected' } }
    );
    job.selectedQuote = quote._id;
    job.status = 'closed';
    job.closedAt = new Date();
    await job.save();

    notifyPainter(painter._id, {
      type: 'quote',
      title: 'تم قبول عرض السعر! 🎉',
      body: `${job.clientName} قبل عرضك بمبلغ ${totalAmount} دج (${JOB_SERVICE_LABELS[job.serviceType] || job.serviceType} • ${job.wilaya}).`,
      link: `/painter/orders/${order._id}`,
      meta: { jobId: String(job._id), quoteId: String(quote._id) }
    });
    sendTelegramMessage(
      `✅ <b>تم قبول عرض سعر</b>\n👤 العميل: ${escapeTelegram(job.clientName)} — ${escapeTelegram(job.clientPhone)}\n` +
      `🧑‍🎨 الدهان: ${escapeTelegram(painter.name)}\n💰 ${totalAmount} دج · ${escapeTelegram(job.wilaya)}`
    ).catch(() => {});

    req.flash('success', `تم قبول عرض ${painter.name} وإنشاء الطلب بنجاح!`);
    res.redirect(`/ar/order/${order.trackingToken}`);
  } catch (err) {
    console.error('Accept quote error:', err);
    req.flash('error', 'تعذر قبول العرض. يرجى المحاولة مرة أخرى.');
    res.redirect(`/ar/job/${req.params.token}`);
  }
});

// ==================== CLIENT ACCOUNT (lightweight email/password) ====================
function clientSession(user) {
  return {
    _id: user._id,
    name: user.name,
    email: user.email,
    phone: user.phone || '',
    role: 'client'
  };
}

router.get('/ar/account/login', (req, res) => {
  if (req.session.user && req.session.user.role === 'client' && !req.session.painter) {
    return res.redirect('/ar/account');
  }
  res.render('account/login', {
    title: 'تسجيل دخول العملاء - بينتيلو برو',
    user: req.session.user || null,
    sessionPainter: req.session.painter || null
  });
});

router.post('/ar/account/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      req.flash('error', 'يرجى إدخال البريد الإلكتروني وكلمة المرور.');
      req.flash('oldInput', { email });
      return res.redirect('/ar/account/login');
    }
    const user = await User.findOne({ email: String(email).toLowerCase().trim() });
    if (!user || !(await user.validatePassword(password))) {
      req.flash('error', 'بيانات الدخول غير صحيحة.');
      req.flash('oldInput', { email });
      return res.redirect('/ar/account/login');
    }
    req.session.user = clientSession(user);
    req.flash('success', `مرحباً بعودتك، ${user.name}!`);
    res.redirect('/ar/account');
  } catch (err) {
    console.error('Client login error:', err);
    req.flash('error', 'حدث خطأ أثناء تسجيل الدخول.');
    res.redirect('/ar/account/login');
  }
});

router.get('/ar/account/register', (req, res) => {
  if (req.session.user && req.session.user.role === 'client' && !req.session.painter) {
    return res.redirect('/ar/account');
  }
  res.render('account/register', {
    title: 'إنشاء حساب عميل - بينتيلو برو',
    user: req.session.user || null,
    sessionPainter: req.session.painter || null
  });
});

router.post('/ar/account/register', async (req, res) => {
  try {
    const { name, phone, email, password, confirmPassword } = req.body;
    const oldInput = { name, phone, email };
    if (!name || !phone || !email || !password) {
      req.flash('error', 'يرجى ملء جميع الحقول المطلوبة.');
      req.flash('oldInput', oldInput);
      return res.redirect('/ar/account/register');
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email))) {
      req.flash('error', 'يرجى إدخال بريد إلكتروني صحيح.');
      req.flash('oldInput', oldInput);
      return res.redirect('/ar/account/register');
    }
    const cleanPhone = getCleanUserData.cleanPhoneNumber(phone);
    if (!cleanPhone) {
      req.flash('error', 'يرجى إدخال رقم هاتف جزائري صحيح.');
      req.flash('oldInput', oldInput);
      return res.redirect('/ar/account/register');
    }
    if (String(password).length < 6) {
      req.flash('error', 'كلمة المرور يجب أن تكون 6 أحرف على الأقل.');
      req.flash('oldInput', oldInput);
      return res.redirect('/ar/account/register');
    }
    if (password !== confirmPassword) {
      req.flash('error', 'تأكيد كلمة المرور غير مطابق.');
      req.flash('oldInput', oldInput);
      return res.redirect('/ar/account/register');
    }
    const exists = await User.findOne({ email: String(email).toLowerCase().trim() });
    if (exists) {
      req.flash('error', 'يوجد حساب مسجل بهذا البريد الإلكتروني. يمكنك تسجيل الدخول.');
      return res.redirect('/ar/account/login');
    }
    const user = new User({
      name: String(name).trim().slice(0, 80),
      email: String(email).toLowerCase().trim(),
      phone: cleanPhone,
      role: 'client'
    });
    await user.setPassword(password);
    await user.save();
    req.session.user = clientSession(user);
    req.flash('success', 'تم إنشاء حسابك بنجاح!');
    res.redirect('/ar/account');
  } catch (err) {
    console.error('Client register error:', err);
    if (err && err.code === 11000) {
      req.flash('error', 'يوجد حساب مسجل بهذا البريد الإلكتروني.');
      return res.redirect('/ar/account/login');
    }
    req.flash('error', 'تعذر إنشاء الحساب. يرجى المحاولة مرة أخرى.');
    res.redirect('/ar/account/register');
  }
});

router.get('/ar/account/logout', (req, res) => {
  if (req.session) {
    req.session.user = null;
    if (req.session.painter) req.session.painter = null;
  }
  res.redirect('/ar');
});

router.get('/ar/account', async (req, res) => {
  try {
    if (req.session.painter) return res.redirect('/painter/dashboard');
    const current = req.session.user;
    if (!current || current.role !== 'client') {
      req.flash('info', 'يرجى تسجيل الدخول للوصول إلى حسابك.');
      return res.redirect('/ar/account/login');
    }
    const userDoc = await User.findById(current._id).lean();
    if (!userDoc) {
      req.session.user = null;
      return res.redirect('/ar/account/login');
    }
    const rx = phoneRegex(userDoc.phone);
    const storeOr = [{ user: userDoc._id }];
    if (rx) storeOr.push({ 'guest.numero': rx });
    const orderOr = [{ client: userDoc._id }];
    if (rx) orderOr.push({ 'guestClient.phone': rx });

    const [storeOrders, paintOrders, jobs] = await Promise.all([
      ProductOrder.find({ $or: storeOr }).sort({ createdAt: -1 }).limit(20).lean(),
      Order.find({ $or: orderOr }).populate('painter', 'name phone profilePicture').sort({ createdAt: -1 }).limit(20).lean(),
      JobRequest.find(rx ? { clientPhone: rx } : { _id: null }).sort({ createdAt: -1 }).limit(20).lean()
    ]);
    const jobIds = jobs.map(j => j._id);
    const quoteRows = jobIds.length ? await Quote.find({ job: { $in: jobIds } }).select('job status').lean() : [];
    const quoteCounts = {};
    quoteRows.forEach(q => { quoteCounts[String(q.job)] = (quoteCounts[String(q.job)] || 0) + 1; });

    res.render('account/dashboard', {
      title: 'حسابي - بينتيلو برو',
      userDoc,
      storeOrders,
      paintOrders,
      jobs,
      quoteCounts,
      orderStatusLabels: ORDER_STATUS_LABELS,
      storeStatusLabels: { pending: 'قيد الانتظار', confirmed: 'مؤكد', shipped: 'تم الشحن', delivered: 'تم التوصيل', cancelled: 'ملغى' },
      jobStatusLabels: { open: 'مفتوح', matched: 'قيد جمع العروض', closed: 'مغلق' }
    });
  } catch (err) {
    console.error('Client account error:', err);
    req.flash('error', 'تعذر تحميل الحساب.');
    res.redirect('/ar');
  }
});

module.exports = router;

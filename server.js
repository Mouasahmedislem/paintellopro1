require('./server-setup'); // Only keep this line if the file actually exists

const express = require('express');
const mongoose = require('mongoose');
const session = require('express-session');
const flash = require('connect-flash');
const cookieParser = require('cookie-parser');
const path = require('path');
const bodyParser = require('body-parser');
require('dotenv').config();

const app = express();

// MongoDB URI
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/paintello';



// MongoDB Connection
mongoose.connect(MONGODB_URI, {
  serverSelectionTimeoutMS: 5000,
  socketTimeoutMS: 45000,
})
.then(() => {
  console.log('✅ MongoDB connected successfully to PAINTELLO-PRO database');
  console.log('   Database:', mongoose.connection.db.databaseName);
})
.catch(err => {
  console.error('❌ MongoDB connection error:', err.message);
  console.log('   Please check your MONGODB_URI in environment variables');
  process.exit(1);
});

// ---------------- FIX: Handle both ESM and CommonJS exports of connect-mongo ----------------
let MongoStoreModule = require('connect-mongo');
// Support ESM default export (v4+ when required via CommonJS)
let MongoStore = MongoStoreModule.default || MongoStoreModule;

let sessionStore;

if (typeof MongoStore.create === 'function') {
  // ----- connect-mongo v4+ (modern API) -----
  sessionStore = MongoStore.create({
    mongoUrl: MONGODB_URI,
    ttl: 14 * 24 * 60 * 60   // 14 days
  });
} else if (typeof MongoStore === 'function') {
  // ----- connect-mongo v3.x or older (legacy API) -----
  const LegacyMongoStore = MongoStore(session);
  sessionStore = new LegacyMongoStore({
    mongooseConnection: mongoose.connection,
    ttl: 14 * 24 * 60 * 60
  });
} else {
  console.error('❌ Unsupported connect-mongo version. Please install connect-mongo@4 or higher.');
  console.error('   Run: npm install connect-mongo@latest');
  process.exit(1);
}
// --------------------------------------------------------------------------------------------
app.locals.fbPixelId = process.env.FB_PIXEL_ID;
// Middleware
app.use(bodyParser.urlencoded({ extended: true }));
app.use(bodyParser.json());
app.use(cookieParser());
app.set('trust proxy', 1);

// Persist Meta _fbc cookie when landing with fbclid
app.use((req, res, next) => {
  if (req.query?.fbclid && !req.cookies?._fbc) {
    const fbc = `fb.1.${Date.now()}.${req.query.fbclid}`;
    req.cookies._fbc = fbc;
    res.cookie('_fbc', fbc, {
      maxAge: 90 * 24 * 60 * 60 * 1000,
      httpOnly: false,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production'
    });
  }
  // First-touch UTM capture (marketing attribution): store campaign params
  // for 90 days so GA4/GTM and lead notifications can credit the ad click.
  const utmKeys = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];
  const utmFromQuery = {};
  utmKeys.forEach(k => { if (req.query?.[k]) utmFromQuery[k] = String(req.query[k]).slice(0, 120); });
  if (Object.keys(utmFromQuery).length && !req.cookies?.pp_utm) {
    res.cookie('pp_utm', encodeURIComponent(JSON.stringify(utmFromQuery)), {
      maxAge: 90 * 24 * 60 * 60 * 1000,
      httpOnly: false,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production'
    });
  }
  next();
});
// Add this inside server.js to feed our templates the app flag
app.use((req, res, next) => {
    const userAgent = req.get('User-Agent') || '';
    const isAndroidApp = userAgent.includes('PaintelloProAndroid');
    
    // This allows us to use <% if (isAndroidApp) { %> inside ANY view file
    res.locals.isAndroidApp = isAndroidApp;
    next();
});

// Session middleware (using the compatible store)
app.use(session({
  secret: process.env.SESSION_SECRET || 'paintello-secret-key-2024',
  resave: false,
  saveUninitialized: false,
  store: sessionStore,
  cookie: {
    secure: process.env.NODE_ENV === 'production',
    httpOnly: true,
    maxAge: 24 * 60 * 60 * 1000,
    sameSite: 'lax'
  }
}));

// Flash middleware
app.use(flash());

// Global locals middleware
app.use((req, res, next) => {
  res.locals.success = req.flash('success');
  res.locals.error   = req.flash('error');
  res.locals.warning = req.flash('warning');
  res.locals.info    = req.flash('info');
  res.locals.oldInput = req.flash('oldInput')[0] || {};
  res.locals.currentUser = req.session.user || null;
  res.locals.currentPainter = req.session.painter || null;
  // Header/nav templates read `user` / `sessionPainter`. Expose them globally
  // so EVERY page (painter dashboard, admin, etc.) shows the logged-in
  // dropdown with Logout — previously only routes passing these explicitly did,
  // which made painter logout unreachable from the portal pages.
  res.locals.user = req.session.user || null;
  res.locals.sessionPainter = req.session.painter || null;
  // The whole platform is Arabic-only (RTL) — every rendered page must be
  // lang="ar" dir="rtl", including shop, checkout, auth, painter & admin areas.
  res.locals.isArabicPath = true;
  res.locals.reqPath = req.originalUrl.split('?')[0];
  next();
});

// Unread notifications badge for logged-in painters (used by header bell).
const Notification = require('./models/Notification');
app.use(async (req, res, next) => {
  res.locals.unreadCount = 0;
  try {
    if (req.session && req.session.painter && req.session.painter._id) {
      res.locals.unreadCount = await Notification.countDocuments({
        recipient: req.session.painter._id,
        read: false
      });
    }
  } catch (e) { /* never block page rendering for the badge */ }
  next();
});

// View engine
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Static files
app.use(express.static(path.join(__dirname, 'public')));
app.use('/favicon',express.static(__dirname + '/favicon'))

app.get('/healty', (req, res) => {
  res.status(200).json({
    status: 'online',
    uptime: process.uptime()
  });
});

// Routes
const indexRoutes = require('./routes/index');
app.use('/', indexRoutes);

const publicRoutes = require('./routes/public');
app.use('/', publicRoutes);

const adminRoutes = require('./routes/admin');
app.use('/admin', adminRoutes);

// Health check
app.get('/health', async (req, res) => {
  const dbStatus = mongoose.connection.readyState === 1 ? 'Connected' : 'Disconnected';
  const cloudinaryStatus = process.env.CLOUDINARY_CLOUD_NAME ? 'Configured' : 'Not configured';
  
  res.json({
    status: 'OK',
    app: 'Paintello Pro',
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV,
    database: {
      status: dbStatus,
      name: mongoose.connection.db?.databaseName || 'Unknown'
    },
    cloudinary: cloudinaryStatus,
    session: req.sessionID ? 'Active' : 'Inactive'
  });
});

// Logout routes — always clear the cookie and go home, even if the
// session-store destroy reports an error (never bounce back to the
// dashboard, which made logout look broken).
function handleLogout(req, res) {
  const userName = req.session?.user?.name || req.session?.painter?.name || 'User';
  const finish = () => {
    res.clearCookie('connect.sid', { path: '/' });
    console.log('✅ Logout successful for:', userName);
    res.redirect('/ar');
  };
  if (!req.session) return finish();
  req.session.destroy((err) => {
    if (err) console.error('Logout destroy error (continuing):', err.message);
    finish();
  });
}
app.get('/index/logout', handleLogout);
app.post('/index/logout', handleLogout);
app.get('/logout', handleLogout);
app.post('/logout', handleLogout);

// Error handling middleware
app.use((err, req, res, next) => {
  console.error('🚨 Server Error:', err.message);
  if (res.headersSent) return next(err);
  
  if (err.code === 'LIMIT_FILE_SIZE') {
    req.flash('error', 'حجم الملف كبير جداً. الحد الأقصى 2 ميغابايت.');
    return res.redirect('back');
  }
  
  if (err.message.includes('image files')) {
    req.flash('error', 'يُسمح بملفات الصور فقط.');
    return res.redirect('back');
  }
  
  res.status(500).render('error', {
    title: 'خطأ في الخادم',
    message: 'حدث خطأ ما! يرجى المحاولة لاحقاً.',
    error: process.env.NODE_ENV === 'development' ? err : {}
  });
});

// 404 handler
app.use((req, res) => {
  res.status(404).render('error', {
    title: 'الصفحة غير موجودة',
    message: 'الصفحة التي تبحث عنها غير موجودة.',
    error: {}
  });
});

// Server startup
const PORT = process.env.PORT || 3000;



module.exports = app;

// Only start server if not imported as module
if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  const http = require('http');
  const server = http.createServer(app);
  server.listen(PORT, () => {
    console.log(`🚀 Server running on port ${PORT}`);
  });
}

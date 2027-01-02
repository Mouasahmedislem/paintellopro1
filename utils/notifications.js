const crypto = require('crypto');
const Notification = require('../models/Notification');

/** Random URL-safe token used for public tracking links (orders / job requests). */
function generateTrackingToken(bytes = 10) {
  return crypto.randomBytes(bytes).toString('hex');
}

/** Create an in-app notification for a painter. Never throws (fire-and-forget). */
async function notifyPainter(painterId, { type = 'system', title, body = '', link = '', meta = null } = {}) {
  if (!painterId || !title) return null;
  try {
    return await Notification.create({ recipient: painterId, type, title, body, link, meta });
  } catch (err) {
    console.error('notifyPainter failed:', err.message);
    return null;
  }
}

module.exports = { notifyPainter, generateTrackingToken };

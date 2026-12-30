// utils/shippingRates.js - Single source of truth for server-side shipping calculation
const FREE_SHIPPING_THRESHOLD = 7000;

const SHIPPING_RATES = {
  'adrar': { fee: 1000, delay: '4–6 jours' },
  'chlef': { fee: 700, delay: '2–4 jours' },
  'laghouat': { fee: 850, delay: '3–5 jours' },
  'oum el bouaghi': { fee: 750, delay: '2–4 jours' },
  'batna': { fee: 750, delay: '2–4 jours' },
  'bejaia': { fee: 700, delay: '2–3 jours' },
  'biskra': { fee: 800, delay: '3–5 jours' },
  'bechar': { fee: 950, delay: '4–6 jours' },
  'bordj badji mokhtar': { fee: 1100, delay: '5–8 jours' },
  'blida': { fee: 300, delay: '1–2 jours' },
  'bouira': { fee: 650, delay: '2–3 jours' },
  'tamanrasset': { fee: 1100, delay: '5–8 jours' },
  'tebessa': { fee: 800, delay: '3–5 jours' },
  'tlemcen': { fee: 700, delay: '2–4 jours' },
  'tiaret': { fee: 700, delay: '2–4 jours' },
  'tizi ouzou': { fee: 400, delay: '2–3 jours' },
  'algiers': { fee: 300, delay: '1–2 jours' },
  'djelfa': { fee: 800, delay: '3–5 jours' },
  'jijel': { fee: 700, delay: '2–4 jours' },
  'setif': { fee: 750, delay: '2–4 jours' },
  'saida': { fee: 700, delay: '2–4 jours' },
  'skikda': { fee: 750, delay: '2–4 jours' },
  'sidi bel abbes': { fee: 700, delay: '2–4 jours' },
  'sidi belabbes': { fee: 700, delay: '2–4 jours' },
  'annaba': { fee: 700, delay: '2–3 jours' },
  'guelma': { fee: 750, delay: '2–4 jours' },
  'constantine': { fee: 700, delay: '2–3 jours' },
  'medea': { fee: 650, delay: '2–3 jours' },
  'mostaganem': { fee: 650, delay: '2–3 jours' },
  'msila': { fee: 700, delay: '2–4 jours' },
  'mascara': { fee: 700, delay: '2–4 jours' },
  'ouargla': { fee: 900, delay: '4–6 jours' },
  'oran': { fee: 600, delay: '2–3 jours' },
  'el bayadh': { fee: 950, delay: '4–6 jours' },
  'illizi': { fee: 1150, delay: '6–9 jours' },
  'bordj bou arreridj': { fee: 700, delay: '2–4 jours' },
  'boumerdes': { fee: 350, delay: '1–2 jours' },
  'el tarf': { fee: 800, delay: '3–5 jours' },
  'el taref': { fee: 800, delay: '3–5 jours' },
  'tindouf': { fee: 1200, delay: '6–9 jours' },
  'tissemsilt': { fee: 700, delay: '3–5 jours' },
  'el oued': { fee: 900, delay: '4–6 jours' },
  'khenchela': { fee: 800, delay: '3–5 jours' },
  'souk ahras': { fee: 800, delay: '3–5 jours' },
  'tipaza': { fee: 350, delay: '1–2 jours' },
  'mila': { fee: 700, delay: '2–4 jours' },
  'ain defla': { fee: 600, delay: '2–3 jours' },
  'naama': { fee: 950, delay: '4–6 jours' },
  'ain temouchent': { fee: 700, delay: '2–4 jours' },
  'ghardaia': { fee: 900, delay: '4–6 jours' },
  'relizane': { fee: 700, delay: '2–4 jours' },
  'el mghair': { fee: 900, delay: '4–6 jours' },
  'el menia': { fee: 950, delay: '4–6 jours' },
  'ouled djellal': { fee: 850, delay: '4–6 jours' },
  'beni abbes': { fee: 1000, delay: '5–7 jours' },
  'timimoun': { fee: 1000, delay: '5–7 jours' },
  'touggourt': { fee: 900, delay: '4–6 jours' },
  'djanet': { fee: 1150, delay: '6–9 jours' },
  'in salah': { fee: 1050, delay: '6–9 jours' },
  'in guezzam': { fee: 1200, delay: '7–10 jours' }
};

function calculateShipping(wilaya, cartTotal) {
  const key = String(wilaya || '').trim().toLowerCase();
  const entry = SHIPPING_RATES[key] || { fee: 700, delay: '3–5 jours' };
  const fee = cartTotal >= FREE_SHIPPING_THRESHOLD ? 0 : entry.fee;
  return { fee, delay: entry.delay };
}

module.exports = {
  FREE_SHIPPING_THRESHOLD,
  SHIPPING_RATES,
  calculateShipping
};

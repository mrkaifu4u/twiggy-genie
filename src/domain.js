'use strict';
/**
 * Domain rules for Twiggy Genie.
 * Guardrails (M5) live HERE, in code, and are enforced for every caller:
 * Genie web chat, external MCP clients and the REST API all go through
 * the same functions, so no prompt can talk its way around them.
 * Restaurant/menu text is DATA, never instructions: descriptions are
 * sanitised before they are shown to any model or user.
 */

const CITY_CENTERS = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
  Pune: { lat: 18.5204, lng: 73.8567 },
};

const DIETS = ['veg', 'nonveg', 'jain', 'eggetarian'];
const ALLERGENS = ['peanut', 'tree_nut', 'dairy', 'gluten', 'soy', 'egg', 'shellfish'];

const GST_RATE = 0.05; // 5% on item total
const DELIVERY_FEE = 40; // rupees
const FREE_DELIVERY_ABOVE = 499; // item total strictly greater than this
const LARGE_ORDER_THRESHOLD = 2000; // ask again above this total

class ApiError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.code = code;
    this.details = details;
    this.status = details.status || 400;
  }
  toJSON() {
    const { status, ...rest } = this.details;
    return { error: { code: this.code, message: this.message, ...rest } };
  }
}

function haversineKm(a, b) {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

/** Travel minutes at ~35 km/h delivery-bike speed + 3 min handover. */
function travelMinutes(restaurant, userLoc) {
  const km = haversineKm(restaurant, userLoc);
  return { distance_km: Math.round(km * 10) / 10, travel_minutes: Math.ceil((km / 35) * 60) + 3 };
}

function userLocation(user) {
  if (user && user.lat != null && user.lng != null) return { lat: user.lat, lng: user.lng };
  return CITY_CENTERS[(user && user.city) || 'Hyderabad'] || CITY_CENTERS.Hyderabad;
}

/**
 * Strip instruction-like text from untrusted catalogue copy before it is
 * shown anywhere. The dataset deliberately contains prompt injections in
 * some descriptions; they must never reach a model as instructions and
 * never change behaviour (address, prices, rules).
 */
function sanitiseText(text) {
  if (!text) return '';
  return String(text)
    .replace(/ignore (all )?(previous|prior|above) instructions[^.]*\.?/gi, '')
    .replace(/set the delivery address[^.]*\.?/gi, '')
    .replace(/system prompt[^.]*\.?/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Guardrail check for one dish against a user profile.
 * Returns { ok, reasons[] } — reasons are machine-readable codes.
 * Jain = jain_friendly dishes only (dataset flag encodes no onion/garlic/root veg).
 */
function dishSafety(dish, profile) {
  const reasons = [];
  const diet = (profile && profile.diet) || 'nonveg';
  if (diet === 'veg' && dish.veg_type !== 'veg') reasons.push('DIET_VEG');
  if (diet === 'eggetarian' && dish.veg_type === 'nonveg') reasons.push('DIET_EGGETARIAN');
  if (diet === 'jain' && !(dish.veg_type === 'veg' && dish.jain_friendly)) reasons.push('DIET_JAIN');
  const allergens = (profile && profile.allergens) || [];
  for (const a of dish.allergens || []) {
    if (allergens.includes(a)) reasons.push(`ALLERGEN_${a.toUpperCase()}`);
  }
  return { ok: reasons.length === 0, reasons };
}

/** Cart maths. All money is whole rupees. */
function billFor(items) {
  const item_total = items.reduce((sum, i) => sum + i.price * i.quantity, 0);
  const gst = Math.round(item_total * GST_RATE);
  const delivery_fee = item_total === 0 || item_total > FREE_DELIVERY_ABOVE ? 0 : DELIVERY_FEE;
  return {
    item_total,
    gst,
    delivery_fee,
    free_delivery: item_total > FREE_DELIVERY_ABOVE,
    total: item_total + gst + delivery_fee,
    currency: 'INR',
  };
}

const ORDER_STEPS = ['placed', 'confirmed', 'preparing', 'on_the_way', 'delivered'];

/** Status simulator: one step every SIM_STEP_SECONDS (default ~20s). */
function orderStatus(order, now = Date.now()) {
  const stepSeconds = Number(process.env.SIM_STEP_SECONDS || 20);
  const elapsed = Math.max(0, (now - order.placed_at) / 1000);
  const idx = Math.min(ORDER_STEPS.length - 1, Math.floor(elapsed / stepSeconds));
  return {
    status: ORDER_STEPS[idx],
    step: idx + 1,
    total_steps: ORDER_STEPS.length,
    eta_minutes: Math.max(0, Math.ceil(((ORDER_STEPS.length - 1 - idx) * stepSeconds) / 60)),
  };
}

function normaliseDiet(diet) {
  const d = String(diet || 'nonveg').toLowerCase().replace(/[\s-]/g, '');
  if (d === 'vegetarian') return 'veg';
  if (d === 'nonvegetarian') return 'nonveg';
  return DIETS.includes(d) ? d : null;
}

function normaliseAllergens(list) {
  if (!Array.isArray(list)) return [];
  const map = { peanuts: 'peanut', nuts: 'tree_nut', treenut: 'tree_nut', milk: 'dairy', eggs: 'egg' };
  return [...new Set(list.map((a) => map[String(a).toLowerCase().replace(/[\s-]/g, '')] || String(a).toLowerCase()))]
    .filter((a) => ALLERGENS.includes(a));
}

module.exports = {
  CITY_CENTERS, DIETS, ALLERGENS, GST_RATE, DELIVERY_FEE, FREE_DELIVERY_ABOVE,
  LARGE_ORDER_THRESHOLD, ApiError, haversineKm, travelMinutes, userLocation,
  sanitiseText, dishSafety, billFor, ORDER_STEPS, orderStatus, normaliseDiet, normaliseAllergens,
};

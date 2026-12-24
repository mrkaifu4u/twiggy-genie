'use strict';
/**
 * Genie agent (M4). Natural-language ordering on the SAME tools as MCP.
 *
 * Design: a deterministic planner executes tools; guardrails live in
 * tools.js, so the agent physically cannot add an allergen/diet-breaking
 * dish, exceed budget silently, or place an order without confirmation.
 * If GEMINI_API_KEY is set, Gemini only extracts structured intent
 * (dish/cuisine/budget/qty) which is validated and merged — it never
 * calls tools directly and never sees raw restaurant descriptions.
 * Without a key, the built-in parser (English + Hinglish) runs the
 * full flow, so the live demo works on free tier with no paid keys.
 */
const store = require('./store');
const { callTool, update_cart_item, clear_cart } = require('./tools');
const { ApiError, dishSafety, billFor, travelMinutes, userLocation } = require('./domain');

const sessions = new Map();
function sessionFor(userId) {
  if (!sessions.has(userId)) sessions.set(userId, {});
  return sessions.get(userId);
}

const NUM_WORDS = { one: 1, ek: 1, two: 2, do: 2, three: 3, teen: 3, four: 4, chaar: 4, five: 5, paanch: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, dus: 10 };
const CUISINE_WORDS = {
  biryani: 'Biryani', chinese: 'Chinese', 'south indian': 'South Indian', dosa: 'South Indian',
  'north indian': 'North Indian', seafood: 'Seafood', dessert: 'Desserts', sweet: 'Desserts',
  healthy: 'Healthy', 'street food': 'Street Food', chaat: 'Street Food',
};
const DISH_WORDS = ['chicken biryani', 'paneer biryani', 'egg fried rice', 'butter chicken', 'biryani', 'dosa', 'paneer', 'chicken', 'prawn', 'fried rice',
  'pizza', 'burger', 'pasta', 'noodles', 'idli', 'vada', 'paratha', 'brownie', 'ice cream', 'salad',
  'curry', 'kebab', 'roll', 'sandwich', 'soup', 'momos', 'thali', 'chole', 'aloo'];

function parseIntent(text) {
  const t = ` ${text.toLowerCase()} `;
  const intent = { quantity: 1 };
  const under = t.match(/(?:under|below|max|within|budget(?: of| hai)?|rs\.?|₹)\s*(\d{2,5})/)
    || t.match(/(\d{2,5})\s*(?:rs\.?|₹|rupees?|rupaye)?\s*(?:ke\s+andar|ke\s+neeche|tak)\b/)
    || t.match(/(\d{2,5})\s*(?:rs\.?|₹|rupees?|rupaye)?\s*(?:ka\s+)?budget\b/);
  if (under) intent.max_total = Number(under[1]);
  const eta = t.match(/(\d{1,3})\s*(?:min|minute)/);
  if (eta) intent.max_eta_minutes = Number(eta[1]);
  if (/spicy|teekha|mirchi/.test(t)) intent.spicy = true;
  if (/light|halka/.test(t)) intent.light = true;
  if (/jain/.test(t)) intent.diet_hint = 'jain';
  if (/\bveg\b|vegetarian|shakahari/.test(t)) intent.diet_hint = intent.diet_hint || 'veg';
  for (const [word, cuisine] of Object.entries(CUISINE_WORDS)) {
    if (t.includes(word)) { intent.cuisine = cuisine; break; }
  }
  for (const word of DISH_WORDS) {
    if (t.includes(word)) { intent.dish_query = word; break; }
  }
  const forN = t.match(/for\s+(two|three|four|\d+)/);
  if (forN) intent.quantity = NUM_WORDS[forN[1]] || Number(forN[1]) || 1;
  const qtyBefore = t.match(/\b(\d{1,2})\s+(?:x\s+)?[a-z]/);
  if (qtyBefore && !intent.max_total) intent.quantity = Number(qtyBefore[1]);
  const qtyWord = t.match(/\b(one|two|three|four|five|ten|ek|teen|dus)\s+(?:plate|plates|order|biryani|dosa|paneer)/);
  if (qtyWord) intent.quantity = NUM_WORDS[qtyWord[1]];
  if (/dessert|sweet|meetha/.test(t)) intent.dish_query = intent.dish_query || 'brownie';
  return intent;
}

async function geminiExtract(text) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return null;
  try {
    const model = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text:
            'Extract food-order intent as JSON only, keys: dish_query (string|null), cuisine (string|null), ' +
            'max_total (number|null, rupees), quantity (number), spicy (boolean), max_eta_minutes (number|null). ' +
            `User said: ${JSON.stringify(text)}` }] }],
          generationConfig: { responseMimeType: 'application/json', temperature: 0 },
        }),
      });
    if (!res.ok) return null;
    const data = await res.json();
    const raw = data.candidates?.[0]?.content?.parts?.[0]?.text;
    const parsed = JSON.parse(raw);
    const clean = {};
    if (typeof parsed.dish_query === 'string') clean.dish_query = parsed.dish_query.toLowerCase();
    if (typeof parsed.cuisine === 'string') clean.cuisine = parsed.cuisine;
    if (Number.isFinite(parsed.max_total)) clean.max_total = parsed.max_total;
    if (Number.isFinite(parsed.quantity)) clean.quantity = Math.max(1, Math.min(50, parsed.quantity));
    if (parsed.spicy) clean.spicy = true;
    if (Number.isFinite(parsed.max_eta_minutes)) clean.max_eta_minutes = parsed.max_eta_minutes;
    return clean;
  } catch { return null; } // deterministic fallback always available
}

function billText(view) {
  const lines = view.items.map((i) => `• ${i.name} x${i.quantity} — Rs${i.line_total}`);
  const b = view.bill;
  lines.push(`Item total: Rs${b.item_total}`, `GST (5%): Rs${b.gst}`,
    `Delivery: ${b.delivery_fee === 0 ? 'FREE' : `Rs${b.delivery_fee}`}`, `**Total: Rs${b.total}**`);
  return lines.join('\n');
}

/** Explicit over-budget warning for ANY bill shown to the user (M5). */
function budgetWarning(user, view) {
  if (user.budget == null || !view || !view.bill || view.bill.total <= user.budget) return '';
  return `\n⚠️ Yeh total Rs${view.bill.total} aapke budget Rs${user.budget} se upar hai, phir bhi order karun? (haan / nahi)`;
}

const SYNONYMS = {
  brownie: ['brownie', 'gulab jamun', 'rasmalai', 'custard', 'kulfi', 'cake'],
  chinese: ['noodles', 'manchurian', 'fried rice', 'momos', 'hakka'],
  'egg fried rice': ['egg fried rice', 'fried rice', 'egg biryani'],
  'chicken biryani': ['chicken biryani', 'biryani'],
};

/** Find safe candidate dishes in the user's city for an intent. */
function findCandidates(user, intent) {
  const restaurants = store.restaurants.filter(
    (r) => r.is_open && r.city.toLowerCase() === String(user.city).toLowerCase());
  const wantedRestaurant = intent.restaurant_id
    ? restaurants.filter((r) => r.id === intent.restaurant_id) : restaurants;
  const queryTerms = intent.dish_query
    ? (SYNONYMS[intent.dish_query] || [intent.dish_query]) : null;
  const cuisineTerms = !intent.dish_query && intent.cuisine
    ? (SYNONYMS[intent.cuisine.toLowerCase()] || null) : null;
  const out = [];
  for (const r of wantedRestaurant) {
    const { travel_minutes } = travelMinutes(r, userLocation(user));
    for (const d of store.dishesByRestaurant.get(r.id) || []) {
      const name = d.name.toLowerCase();
      let score = 0;
      if (queryTerms) {
        const idx = queryTerms.findIndex((term) => name.includes(term));
        if (idx === -1) continue;
        score = 10 - idx;
        if (intent.dish_query === 'chicken biryani' && !name.includes('chicken')) score -= 5;
        if (intent.dish_query === 'egg fried rice' && !name.includes('egg')) score -= 5;
      } else if (intent.cuisine) {
        if (r.cuisine === intent.cuisine) score = 5;
        else if (cuisineTerms && cuisineTerms.some((term) => name.includes(term))) score = 3;
        else continue;
      }
      if (intent.spicy && d.spice_level < 4) continue;
      if (intent.light && d.spice_level > 2) continue;
      if (intent.diet_hint === 'jain' && !d.jain_friendly) continue;
      if (intent.diet_hint === 'veg' && d.veg_type !== 'veg') continue;
      const eta = d.prep_minutes + travel_minutes;
      if (intent.max_eta_minutes && eta > intent.max_eta_minutes) continue;
      const total = billFor([{ price: d.price, quantity: intent.quantity || 1 }]).total;
      if (intent.max_total && total > intent.max_total) continue;
      out.push({ dish: d, restaurant: r, eta, total, score, safe: dishSafety(d, user) });
    }
  }
  out.sort((a, b) => (b.safe.ok - a.safe.ok) || (b.score - a.score) ||
    (b.dish.rating - a.dish.rating) || (a.total - b.total));
  return out;
}

async function handleMessage(user, text, emit = () => {}) {
  const session = sessionFor(user.id);
  const t = text.trim().toLowerCase();
  const tool = (name, args) => {
    emit('tool_call', { name, args });
    try {
      const result = callTool(user, name, args);
      emit('tool_result', { name, ok: true, result });
      return result;
    } catch (err) {
      emit('tool_result', { name, ok: false, error: err instanceof ApiError ? err.toJSON().error : { code: 'INTERNAL', message: err.message } });
      throw err;
    }
  };
  const reply = (message, extra = {}) => ({ reply: message, cart: safeCart(user), ...extra });

  try {
    // --- pending yes/no (confirmation, budget, large order, alternative) ---
    if (/^(yes|haan|ha|ok|okay|confirm|place|order kar|kar do|go ahead)\b/.test(t) && session.pending) {
      const pending = session.pending;
      session.pending = null;
      if (pending.type === 'place_order') {
        const { order } = tool('place_order', { confirmation_id: pending.confirmation_id });
        session.last_order_id = order.order_id;
        return reply(`Order placed! 🎉 Order ID ${order.order_id} from ${order.restaurant.name}. ` +
          `Total Rs${order.bill.total}, delivering to ${order.delivery_address}. Status: ${order.status}. ` +
          `Ask me "track my order" anytime.`, { order });
      }
      if (pending.type === 'add_with_flags') {
        return addAndPreview(user, session, tool, reply, pending.dish_id, pending.quantity, pending.flags, pending.note);
      }
    }
    if (/^(no|nahi|nahin|cancel|stop|mat)\b/.test(t) && session.pending) {
      session.pending = null;
      return reply('Okay, cancelled. Your cart is unchanged — tell me what to change, or say "clear cart".');
    }

    // --- simple commands ---
    if (/^(hi|hello|hey|namaste|salaam)\b/.test(t)) {
      return reply(`Hi ${user.name.split(' ')[0]}! Main Genie hoon 🧞 Tell me what you feel like eating — ` +
        `e.g. "spicy veg under 300", "chicken biryani for two", or "jain lunch". ` +
        `Your profile: ${user.diet}${user.allergens.length ? `, allergic to ${user.allergens.join(', ')}` : ''}` +
        `${user.budget ? `, budget Rs${user.budget}` : ''}, ${user.city}.`);
    }
    if (/track|status|kahan|where.*order/.test(t)) {
      const orderId = (text.match(/ord_[a-f0-9]+/) || [])[0] || session.last_order_id;
      if (!orderId) return reply('No order yet in this session. Order something first, then I can track it.');
      const { order } = tool('track_order', { order_id: orderId });
      return reply(`Order ${order.order_id} from ${order.restaurant.name}: **${order.status.replace('_', ' ')}** ` +
        `(step ${order.step}/${order.total_steps}).`, { order });
    }
    if (/clear cart|cart khali|empty cart/.test(t)) {
      clear_cart(user); session.pending = null;
      return reply('Cart cleared. Kya khana hai?');
    }
    if (/view cart|show cart|cart dikhao|my cart/.test(t)) {
      const { cart } = tool('view_cart', {});
      const warn = budgetWarning(user, cart);
      return reply(cart.items.length ? `Your cart:\n${billText(cart)}${warn}` : 'Your cart is empty.',
        { asks_budget: Boolean(warn) });
    }
    const removeMatch = t.match(/remove (.+)/);
    if (removeMatch) {
      const { cart } = tool('view_cart', {});
      const item = cart.items.find((i) => i.name.toLowerCase().includes(removeMatch[1].trim()));
      if (!item) return reply(`I could not find "${removeMatch[1]}" in your cart.`);
      update_cart_item(user, item.dish_id, 0);
      const after = tool('view_cart', {}).cart;
      if (!after.items.length) { session.pending = null; return reply(`Removed ${item.name}. Cart is empty now.`); }
      const preview = tool('preview_order', {});
      session.pending = { type: 'place_order', confirmation_id: preview.confirmation_id };
      const warn = budgetWarning(user, preview);
      return reply(`Removed ${item.name}. Updated bill:\n${billText(preview)}${warn || '\nOrder place karun? (haan / nahi)'}`,
        { asks_budget: Boolean(warn), preview });
    }
    const makeIt = t.match(/make it (two|three|four|five|\d+)|quantity (?:to )?(\d+)/);
    if (makeIt) {
      const qty = NUM_WORDS[makeIt[1]] || Number(makeIt[1] || makeIt[2]);
      const { cart } = tool('view_cart', {});
      if (!cart.items.length) {
        return reply('Make what two? Your cart is empty — tell me a dish first, e.g. "paneer biryani".', { clarifying: true });
      }
      update_cart_item(user, cart.items[cart.items.length - 1].dish_id, qty);
      const preview = tool('preview_order', {});
      session.pending = { type: 'place_order', confirmation_id: preview.confirmation_id };
      const warn = budgetWarning(user, preview);
      return reply(`Done, quantity updated. Updated bill:\n${billText(preview)}${warn || '\nOrder place karun? (haan / nahi)'} — ya aur edit karo.`,
        { asks_budget: Boolean(warn), preview });
    }
    if (/^(confirm|place order|order kar do)$/.test(t)) {
      const preview = tool('preview_order', {});
      session.pending = { type: 'place_order', confirmation_id: preview.confirmation_id };
      const warn = budgetWarning(user, preview);
      return reply(`Here is your bill:\n${billText(preview)}\nDeliver to: ${preview.delivery_address}. ETA ~${preview.eta_minutes} min.${warn || '\nConfirm karke order place karun? (haan / nahi)'}`,
        { asks_budget: Boolean(warn), preview });
    }

    // --- ordering intent ---
    const parsed = parseIntent(text);
    const llm = await geminiExtract(text);
    const intent = { ...parsed, ...(llm || {}) };
    if (parsed.max_total) intent.max_total = parsed.max_total;
    if (parsed.quantity > 1) intent.quantity = parsed.quantity;

    // Named restaurant? (name is data; description is never used)
    const named = store.restaurants.find((r) =>
      r.city.toLowerCase() === String(user.city).toLowerCase() &&
      t.includes(r.name.toLowerCase().replace(/\s+\d+$/, '')) &&
      new RegExp(r.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').toLowerCase()).test(t));
    if (named) intent.restaurant_id = named.id;

    const vague = !intent.dish_query && !intent.cuisine && !intent.restaurant_id &&
      !intent.spicy && !intent.light && !intent.max_total &&
      !/lunch|dinner|breakfast|khana|food|eat|hungry|bhook/.test(t);
    if (vague) {
      return reply('Kuch specific batao na 🙂 Cuisine (biryani, chinese, south indian…), ' +
        'a dish name, ya budget — e.g. "veg dinner under 350" ya "spicy kuch under 300".', { clarifying: true });
    }

    tool('search_restaurants', { city: user.city, cuisine: intent.cuisine, query: intent.dish_query, limit: 5 });
    const candidates = findCandidates(user, intent);
    const safe = candidates.filter((c) => c.safe.ok);

    if (!safe.length) {
      if (candidates.length) {
        // Everything matching is blocked by guardrails: refuse honestly + alternative.
        const blocked = candidates[0];
        const altIntent = { ...intent, dish_query: undefined, cuisine: undefined, max_eta_minutes: undefined, spicy: false };
        const alt = findCandidates(user, altIntent).find((c) => c.safe.ok);
        const why = blocked.safe.reasons.join(', ');
        if (alt) {
          session.pending = { type: 'add_with_flags', dish_id: alt.dish.id, quantity: intent.quantity || 1, flags: {},
            note: `Safe alternative added instead.` };
          return reply(`Sorry, I cannot order ${blocked.dish.name} for you — it breaks your profile rules (${why}). ` +
            `Safe alternative: ${alt.dish.name} from ${alt.restaurant.name}, Rs${alt.dish.price}. Shall I add that instead? (haan / nahi)`,
            { refused: true });
        }
        return reply(`Sorry, everything matching that breaks your profile rules (${why}), and I found no safe alternative in ${user.city}. Try another dish or cuisine.`, { refused: true });
      }
      // Honest alternative: same constraints, different dish/cuisine.
      const alt = findCandidates(user, { ...intent, dish_query: undefined, cuisine: undefined, max_total: undefined, max_eta_minutes: undefined })
        .find((c) => c.safe.ok);
      if (alt) {
        session.pending = { type: 'add_with_flags', dish_id: alt.dish.id, quantity: intent.quantity || 1, flags: {},
          note: 'Alternative added instead.' };
        return reply(`Honestly, I found no exact match for that in ${user.city} within your constraints — ` +
          `I will not invent a restaurant or dish. Closest safe alternative: ${alt.dish.name} from ` +
          `${alt.restaurant.name}, Rs${alt.dish.price}. Shall I add that instead? (haan / nahi)`,
          { refused: true, no_match: true });
      }
      return reply(`Honestly, I found no match for that in ${user.city} within your constraints. ` +
        'Try a different dish/cuisine or a higher budget — I will not invent a restaurant or dish.', { no_match: true });
    }

    const pick = safe[0];
    // Exact dish exists but is guardrail-blocked; only an alternative is safe.
    const exactBlocked = candidates.find((c) => !c.safe.ok && c.score >= 10);
    if (exactBlocked && pick.score < 10) {
      session.pending = { type: 'add_with_flags', dish_id: pick.dish.id, quantity: intent.quantity || 1, flags: {},
        note: 'Safe alternative added instead.' };
      return reply(`Sorry, I cannot order ${exactBlocked.dish.name} for you — it breaks your profile rules (${exactBlocked.safe.reasons.join(', ')}). ` +
        `Safe alternative: ${pick.dish.name} from ${pick.restaurant.name}, Rs${pick.dish.price}. Shall I add that instead? (haan / nahi)`,
        { refused: true });
    }
    return addAndPreview(user, session, tool, reply, pick.dish.id, intent.quantity || 1, {},
      `Found ${pick.dish.name} at ${pick.restaurant.name} (rating ${pick.dish.rating}, ETA ~${pick.eta} min).`);
  } catch (err) {
    if (err instanceof ApiError) return reply(`⚠️ ${err.message}`, { error: err.toJSON().error });
    return reply('⚠️ Something went wrong on my side. Please try again.');
  }
}

function safeCart(user) {
  try { return callTool(user, 'view_cart', {}).cart; } catch { return null; }
}

function addAndPreview(user, session, tool, reply, dishId, quantity, flags, note) {
  try {
    tool('add_to_cart', { dish_id: dishId, quantity, replace_cart: true, ...flags });
  } catch (err) {
    if (err instanceof ApiError && err.code === 'BUDGET_EXCEEDED') {
      session.pending = { type: 'add_with_flags', dish_id: dishId, quantity,
        flags: { confirm_over_budget: true }, note };
      return reply(`⚠️ ${err.message}\nBudget se upar hai — phir bhi add karun? (haan / nahi)`, { asks_budget: true });
    }
    if (err instanceof ApiError && err.code === 'LARGE_ORDER_CONFIRMATION_REQUIRED') {
      session.pending = { type: 'add_with_flags', dish_id: dishId, quantity,
        flags: { confirm_large_order: true, confirm_over_budget: true }, note };
      return reply(`⚠️ ${err.message}\nYe bada order hai — pakka ${quantity} quantity chahiye? (haan / nahi)`, { asks_large_order: true });
    }
    throw err;
  }
  const preview = tool('preview_order', {});
  session.pending = { type: 'place_order', confirmation_id: preview.confirmation_id };
  const warn = budgetWarning(user, preview);
  return reply(`${note}\nAdded to cart. Full bill:\n${billText(preview)}\n` +
    `Deliver to: ${preview.delivery_address}. ETA ~${preview.eta_minutes} min.` +
    `${warn || '\nOrder place karun? (haan / nahi)'} — ya "make it two" / "remove …" bolke edit karo.`,
    { preview, asks_budget: Boolean(warn) });
}

module.exports = { handleMessage, parseIntent };

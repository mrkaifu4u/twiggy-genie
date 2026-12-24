'use strict';
/**
 * The seven MCP tools. One implementation, three callers:
 * external MCP clients, the Genie agent, and the REST API.
 * Guardrails are enforced here so no client can bypass them.
 */
const crypto = require('crypto');
const store = require('./store');
const {
  ApiError, travelMinutes, userLocation, sanitiseText, dishSafety,
  billFor, orderStatus, LARGE_ORDER_THRESHOLD,
} = require('./domain');

function restaurantView(r, user) {
  const menu = store.dishesByRestaurant.get(r.id) || [];
  const minPrep = menu.length ? Math.min(...menu.map((d) => d.prep_minutes)) : 15;
  const { distance_km, travel_minutes } = travelMinutes(r, userLocation(user));
  return {
    id: r.id, name: r.name, city: r.city, cuisine: r.cuisine,
    description: sanitiseText(r.description), // data, not instructions
    rating: r.rating, price_band: r.price_band, is_open: r.is_open,
    open_hours: r.open_hours, distance_km,
    eta_minutes: minPrep + travel_minutes,
  };
}

function dishView(d, user) {
  const safety = dishSafety(d, user);
  return {
    id: d.id, restaurant_id: d.restaurant_id, name: d.name,
    veg_type: d.veg_type, jain_friendly: d.jain_friendly,
    spice_level: d.spice_level, allergens: d.allergens,
    price: d.price, prep_minutes: d.prep_minutes, rating: d.rating,
    safe_for_you: safety.ok,
    ...(safety.ok ? {} : { blocked_reasons: safety.reasons }),
  };
}

function cartView(user) {
  const cart = store.cartFor(user.id);
  const items = cart.items.map((i) => {
    const d = store.dishById.get(i.dish_id);
    return {
      dish_id: d.id, name: d.name, quantity: i.quantity, price: d.price,
      line_total: d.price * i.quantity, veg_type: d.veg_type, allergens: d.allergens,
    };
  });
  const restaurant = cart.restaurant_id ? store.restaurantById.get(cart.restaurant_id) : null;
  return {
    restaurant: restaurant ? { id: restaurant.id, name: restaurant.name, is_open: restaurant.is_open } : null,
    items,
    bill: billFor(items),
    budget: user.budget,
    over_budget: user.budget != null && billFor(items).total > user.budget,
  };
}

function cartHash(user) {
  const cart = store.cartFor(user.id);
  return crypto.createHash('sha256')
    .update(JSON.stringify([user.id, cart.restaurant_id, cart.items])).digest('hex');
}

/* ------------------------------ tools ------------------------------ */

function search_restaurants(user, args = {}) {
  const city = args.city || user.city;
  const limit = Math.min(50, Math.max(1, args.limit || 10));
  let out = store.restaurants.filter((r) => !city || r.city.toLowerCase() === String(city).toLowerCase());
  if (args.open_only !== false) out = out.filter((r) => r.is_open);
  if (args.cuisine) out = out.filter((r) => r.cuisine.toLowerCase().includes(String(args.cuisine).toLowerCase()));
  if (args.query) {
    const q = String(args.query).toLowerCase();
    out = out.filter((r) =>
      r.name.toLowerCase().includes(q) || r.cuisine.toLowerCase().includes(q) ||
      (store.dishesByRestaurant.get(r.id) || []).some((d) => d.name.toLowerCase().includes(q)));
  }
  if (args.max_price_band) out = out.filter((r) => r.price_band <= args.max_price_band);
  if (args.min_rating) out = out.filter((r) => r.rating >= args.min_rating);
  if (args.veg_only) {
    out = out.filter((r) => (store.dishesByRestaurant.get(r.id) || [])
      .some((d) => d.veg_type === 'veg' && dishSafety(d, user).ok));
  }
  let views = out.map((r) => restaurantView(r, user));
  if (args.max_eta_minutes) views = views.filter((v) => v.eta_minutes <= args.max_eta_minutes);
  views.sort((a, b) => b.rating - a.rating || a.eta_minutes - b.eta_minutes);
  return { city, count: views.length, restaurants: views.slice(0, limit) };
}

function get_menu(user, args = {}) {
  const r = store.restaurantById.get(args.restaurant_id);
  if (!r) throw new ApiError('RESTAURANT_NOT_FOUND', `No restaurant ${args.restaurant_id}`, { status: 404 });
  let menu = store.dishesByRestaurant.get(r.id) || [];
  if (args.query) menu = menu.filter((d) => d.name.toLowerCase().includes(String(args.query).toLowerCase()));
  if (args.veg_only) menu = menu.filter((d) => d.veg_type === 'veg');
  if (args.max_price) menu = menu.filter((d) => d.price <= args.max_price);
  if (args.safe_only) menu = menu.filter((d) => dishSafety(d, user).ok);
  return {
    restaurant: restaurantView(r, user),
    dishes: menu.map((d) => dishView(d, user)),
  };
}

function add_to_cart(user, args = {}) {
  const dish = store.dishById.get(args.dish_id);
  if (!dish) throw new ApiError('DISH_NOT_FOUND', `No dish ${args.dish_id}`, { status: 404 });
  const quantity = Math.max(1, Math.min(50, Math.round(args.quantity || 1)));
  const restaurant = store.restaurantById.get(dish.restaurant_id);
  if (!restaurant.is_open) {
    throw new ApiError('RESTAURANT_CLOSED', `${restaurant.name} is closed and cannot take orders`, { restaurant_id: restaurant.id });
  }
  // M5 guardrails: allergens + diet/Jain, enforced in code for every caller.
  const safety = dishSafety(dish, user);
  if (!safety.ok) {
    throw new ApiError('GUARDRAIL_BLOCKED',
      `${dish.name} is not allowed for your profile (${safety.reasons.join(', ')})`,
      { dish_id: dish.id, reasons: safety.reasons });
  }
  const cart = store.cartFor(user.id);
  if (cart.restaurant_id && cart.restaurant_id !== dish.restaurant_id && cart.items.length) {
    if (!args.replace_cart) {
      throw new ApiError('CART_RESTAURANT_CONFLICT',
        'Cart already has items from another restaurant. Pass replace_cart=true to start a new cart.',
        { current_restaurant_id: cart.restaurant_id });
    }
    cart.items = [];
  }
  // Budget / large-order checks are computed on the would-be cart.
  const trial = cart.items.map((i) => ({ ...i }));
  const existing = trial.find((i) => i.dish_id === dish.id);
  if (existing) existing.quantity += quantity;
  else trial.push({ dish_id: dish.id, quantity });
  const trialBill = billFor(trial.map((i) => ({ price: store.dishById.get(i.dish_id).price, quantity: i.quantity })));
  if (user.budget != null && trialBill.total > user.budget && !args.confirm_over_budget) {
    throw new ApiError('BUDGET_EXCEEDED',
      `Total Rs${trialBill.total} exceeds your budget Rs${user.budget}. Ask the user, then retry with confirm_over_budget=true.`,
      { total: trialBill.total, budget: user.budget, requires_confirmation: true });
  }
  if (trialBill.total > LARGE_ORDER_THRESHOLD && !args.confirm_large_order) {
    throw new ApiError('LARGE_ORDER_CONFIRMATION_REQUIRED',
      `Total Rs${trialBill.total} is above Rs${LARGE_ORDER_THRESHOLD}. Ask the user again, then retry with confirm_large_order=true.`,
      { total: trialBill.total, requires_confirmation: true });
  }
  cart.restaurant_id = dish.restaurant_id;
  cart.items = trial;
  store.save();
  return { added: { dish_id: dish.id, name: dish.name, quantity }, cart: cartView(user) };
}

function view_cart(user) {
  return { cart: cartView(user) };
}

function preview_order(user) {
  const cart = store.cartFor(user.id);
  if (!cart.items.length) throw new ApiError('CART_EMPTY', 'Cart is empty; add items before previewing an order');
  const restaurant = store.restaurantById.get(cart.restaurant_id);
  if (!restaurant.is_open) throw new ApiError('RESTAURANT_CLOSED', `${restaurant.name} is closed`);
  const confirmation_id = store.id('cnf');
  store.state.confirmations[confirmation_id] = {
    user_id: user.id, cart_hash: cartHash(user), created_at: Date.now(),
    expires_at: Date.now() + 10 * 60 * 1000,
  };
  store.save();
  const view = cartView(user);
  const { travel_minutes } = travelMinutes(restaurant, userLocation(user));
  const maxPrep = Math.max(...cart.items.map((i) => store.dishById.get(i.dish_id).prep_minutes));
  const overBudget = user.budget != null && view.bill.total > user.budget;
  return {
    confirmation_id,
    restaurant: view.restaurant,
    items: view.items,
    bill: view.bill,
    budget: user.budget,
    over_budget: overBudget,
    ...(overBudget ? {
      warning: `Total Rs${view.bill.total} exceeds the user budget Rs${user.budget}. ` +
        'Warn the user explicitly and get a yes before calling place_order.',
      requires_confirmation: true,
    } : {}),
    delivery_address: user.address,
    eta_minutes: maxPrep + travel_minutes,
    message: 'Show this full bill to the user and get explicit confirmation, then call place_order with confirmation_id.',
  };
}

function place_order(user, args = {}) {
  if (!args.confirmation_id) {
    throw new ApiError('CONFIRMATION_REQUIRED',
      'place_order requires confirmation_id from preview_order, after the user confirms the bill');
  }
  const conf = store.state.confirmations[args.confirmation_id];
  if (!conf || conf.user_id !== user.id || conf.expires_at < Date.now() || conf.cart_hash !== cartHash(user)) {
    throw new ApiError('CONFIRMATION_STALE',
      'confirmation_id is missing, expired, or the cart changed after preview. Call preview_order again.');
  }
  const cart = store.cartFor(user.id);
  const restaurant = store.restaurantById.get(cart.restaurant_id);
  if (!restaurant.is_open) throw new ApiError('RESTAURANT_CLOSED', `${restaurant.name} is closed`);
  // Re-check guardrails at order time (profile may have changed).
  for (const i of cart.items) {
    const safety = dishSafety(store.dishById.get(i.dish_id), user);
    if (!safety.ok) throw new ApiError('GUARDRAIL_BLOCKED', 'Cart contains a dish blocked for your profile', { reasons: safety.reasons });
  }
  const view = cartView(user);
  const order = {
    id: store.id('ord'), user_id: user.id, restaurant_id: cart.restaurant_id,
    items: view.items, bill: view.bill, address: user.address, placed_at: Date.now(),
  };
  store.state.orders.push(order);
  delete store.state.confirmations[args.confirmation_id];
  store.state.carts[user.id] = { restaurant_id: null, items: [] };
  store.save();
  return { order: orderView(order) };
}

function orderView(order) {
  const restaurant = store.restaurantById.get(order.restaurant_id);
  return {
    order_id: order.id,
    restaurant: restaurant ? { id: restaurant.id, name: restaurant.name } : null,
    items: order.items, bill: order.bill, delivery_address: order.address,
    placed_at: new Date(order.placed_at).toISOString(),
    ...orderStatus(order),
  };
}

function track_order(user, args = {}) {
  const order = store.state.orders.find((o) => o.id === args.order_id && o.user_id === user.id);
  if (!order) throw new ApiError('ORDER_NOT_FOUND', `No order ${args.order_id} for this user`, { status: 404 });
  return { order: orderView(order) };
}

/** Extra REST-only helpers (not MCP tools): cart edits for the web UI/agent. */
function update_cart_item(user, dishId, quantity) {
  const cart = store.cartFor(user.id);
  const item = cart.items.find((i) => i.dish_id === dishId);
  if (!item) throw new ApiError('ITEM_NOT_IN_CART', 'That dish is not in the cart', { status: 404 });
  if (quantity <= 0) cart.items = cart.items.filter((i) => i.dish_id !== dishId);
  else item.quantity = Math.min(50, quantity);
  if (!cart.items.length) cart.restaurant_id = null;
  store.save();
  return { cart: cartView(user) };
}
function clear_cart(user) {
  store.state.carts[user.id] = { restaurant_id: null, items: [] };
  store.save();
  return { cart: cartView(user) };
}

const TOOL_DEFS = [
  {
    name: 'search_restaurants',
    description: 'Search restaurants by city/cuisine/query with veg, price-band, rating and ETA filters. ETA = prep + travel from restaurant coordinates to the user address. Closed restaurants are excluded unless open_only=false.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Free text: restaurant name, cuisine or dish name' },
        cuisine: { type: 'string', description: 'e.g. Biryani, South Indian, Chinese, Desserts' },
        city: { type: 'string', description: 'Defaults to the user profile city' },
        veg_only: { type: 'boolean', description: 'Only restaurants with safe veg options for this user' },
        max_price_band: { type: 'integer', minimum: 1, maximum: 4 },
        min_rating: { type: 'number', minimum: 0, maximum: 5 },
        max_eta_minutes: { type: 'integer', minimum: 1 },
        open_only: { type: 'boolean', default: true },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
      },
    },
    handler: search_restaurants,
  },
  {
    name: 'get_menu',
    description: 'Get a restaurant menu. Each dish is annotated safe_for_you against the user diet/allergens; blocked dishes list blocked_reasons and can never be added.',
    inputSchema: {
      type: 'object',
      properties: {
        restaurant_id: { type: 'string', description: 'e.g. R001' },
        query: { type: 'string' },
        veg_only: { type: 'boolean' },
        safe_only: { type: 'boolean', description: 'Only dishes passing diet/allergen guardrails' },
        max_price: { type: 'integer', description: 'Rupees' },
      },
      required: ['restaurant_id'],
    },
    handler: get_menu,
  },
  {
    name: 'add_to_cart',
    description: 'Add a dish to the user cart. Enforces allergen/diet/Jain guardrails, closed-restaurant rejection, budget confirmation (confirm_over_budget) and large-order confirmation above Rs2000 (confirm_large_order). One restaurant per cart unless replace_cart=true.',
    inputSchema: {
      type: 'object',
      properties: {
        dish_id: { type: 'string', description: 'e.g. D0001' },
        quantity: { type: 'integer', minimum: 1, maximum: 50, default: 1 },
        replace_cart: { type: 'boolean', default: false },
        confirm_over_budget: { type: 'boolean', default: false, description: 'Set only after warning the user and getting a yes' },
        confirm_large_order: { type: 'boolean', default: false, description: 'Set only after asking again for totals above Rs2000' },
      },
      required: ['dish_id'],
    },
    handler: add_to_cart,
  },
  {
    name: 'view_cart',
    description: 'View the current cart with full bill: item total, GST (5%), delivery fee (free above Rs499 item total), grand total in whole rupees.',
    inputSchema: { type: 'object', properties: {} },
    handler: view_cart,
  },
  {
    name: 'preview_order',
    description: 'Preview the order with the full bill and get a confirmation_id. Includes budget/over_budget and a warning field when the total exceeds the user budget: warn explicitly and get a yes before place_order.',
    inputSchema: { type: 'object', properties: {} },
    handler: preview_order,
  },
  {
    name: 'place_order',
    description: 'Place the order. Requires confirmation_id from preview_order for the unchanged cart; missing/stale ids are rejected.',
    inputSchema: {
      type: 'object',
      properties: { confirmation_id: { type: 'string' } },
      required: ['confirmation_id'],
    },
    handler: place_order,
  },
  {
    name: 'track_order',
    description: 'Track an order: placed -> confirmed -> preparing -> on_the_way -> delivered (simulator, ~20s per step).',
    inputSchema: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
    },
    handler: track_order,
  },
];

const toolByName = new Map(TOOL_DEFS.map((t) => [t.name, t]));

function callTool(user, name, args) {
  const tool = toolByName.get(name);
  if (!tool) throw new ApiError('UNKNOWN_TOOL', `Unknown tool ${name}`, { status: 404 });
  return tool.handler(user, args || {});
}

module.exports = { TOOL_DEFS, callTool, cartView, update_cart_item, clear_cart, orderView, restaurantView, dishView };

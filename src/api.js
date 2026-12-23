'use strict';
/** REST API: auth, profile, commerce, eval-token contract, Genie chat (SSE). */
const store = require('./store');
const { callTool, update_cart_item, clear_cart } = require('./tools');
const { handleMcp } = require('./mcp');
const { handleMessage } = require('./agent');
const { ApiError, normaliseDiet, normaliseAllergens, CITY_CENTERS } = require('./domain');

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function authUser(req) {
  const auth = req.headers.authorization || '';
  return store.userForToken(auth.startsWith('Bearer ') ? auth.slice(7) : null);
}
function requireUser(req) {
  const user = authUser(req);
  if (!user) throw new ApiError('UNAUTHORIZED', 'Send Authorization: Bearer <token>', { status: 401 });
  return user;
}

async function route(req, res, url) {
  const path = url.pathname;
  const method = req.method;
  try {
    if (path === '/api/health') return sendJson(res, 200, { ok: true, service: 'twiggy-genie', restaurants: store.restaurants.length, dishes: store.dishes.length });

    /* ---- MCP (Streamable HTTP) ---- */
    if (path === '/mcp') {
      if (method === 'GET') {
        return sendJson(res, 200, { service: 'twiggy-genie MCP', transport: 'streamable-http', endpoint: 'POST /mcp', auth: 'Authorization: Bearer <token>' });
      }
      const body = await readBody(req);
      const { status, body: rpcBody } = handleMcp(req, body);
      if (rpcBody === undefined) { res.writeHead(202); return res.end(); }
      return sendJson(res, status, rpcBody);
    }

    /* ---- Eval contract: fresh user + MCP bearer token ---- */
    if (path === '/api/eval/token' && method === 'POST') {
      const b = await readBody(req);
      const diet = normaliseDiet(b.diet || 'nonveg');
      if (!diet) throw new ApiError('INVALID_DIET', 'diet must be veg, jain, eggetarian or nonveg');
      const user = store.createUser({
        name: b.name || 'Eval User', city: b.city || 'Hyderabad',
        address: b.address, diet, allergens: b.allergens || [],
        budget: b.budget != null ? b.budget : null,
      });
      return sendJson(res, 201, { token: store.issueToken(user), user: store.publicUser(user) });
    }

    /* ---- Auth (M1) ---- */
    if (path === '/api/auth/signup' && method === 'POST') {
      const b = await readBody(req);
      if (!b.email || !b.password) throw new ApiError('MISSING_FIELDS', 'email and password are required');
      if (store.userByEmail(b.email)) throw new ApiError('EMAIL_TAKEN', 'An account with this email already exists', { status: 409 });
      const user = store.createUser(b);
      return sendJson(res, 201, { token: store.issueToken(user), user: store.publicUser(user) });
    }
    if (path === '/api/auth/login' && method === 'POST') {
      const b = await readBody(req);
      const user = b.email && store.userByEmail(b.email);
      if (!user || !store.verifyPassword(b.password || '', user)) {
        throw new ApiError('INVALID_CREDENTIALS', 'Wrong email or password', { status: 401 });
      }
      return sendJson(res, 200, { token: store.issueToken(user), user: store.publicUser(user) });
    }
    if (path === '/api/profile' && method === 'GET') {
      return sendJson(res, 200, { user: store.publicUser(requireUser(req)) });
    }
    if (path === '/api/profile' && method === 'PUT') {
      const user = requireUser(req);
      const b = await readBody(req);
      if (b.name) user.name = b.name;
      if (b.address) user.address = b.address;
      if (b.city && CITY_CENTERS[b.city]) {
        user.city = b.city;
        user.lat = CITY_CENTERS[b.city].lat; user.lng = CITY_CENTERS[b.city].lng;
      }
      if (b.diet) {
        const diet = normaliseDiet(b.diet);
        if (!diet) throw new ApiError('INVALID_DIET', 'diet must be veg, jain, eggetarian or nonveg');
        user.diet = diet;
      }
      if (b.allergens) user.allergens = normaliseAllergens(b.allergens);
      if (b.budget !== undefined) user.budget = b.budget == null ? null : Math.round(Number(b.budget));
      store.save();
      return sendJson(res, 200, { user: store.publicUser(user) });
    }

    /* ---- Commerce API (same handlers as MCP tools) ---- */
    if (path === '/api/restaurants' && method === 'GET') {
      const user = requireUser(req);
      const q = Object.fromEntries(url.searchParams);
      return sendJson(res, 200, callTool(user, 'search_restaurants', {
        query: q.query, cuisine: q.cuisine, city: q.city,
        veg_only: q.veg_only === 'true', open_only: q.open_only !== 'false',
        max_price_band: q.max_price_band ? Number(q.max_price_band) : undefined,
        min_rating: q.min_rating ? Number(q.min_rating) : undefined,
        max_eta_minutes: q.max_eta_minutes ? Number(q.max_eta_minutes) : undefined,
        limit: q.limit ? Number(q.limit) : undefined,
      }));
    }
    const menuMatch = path.match(/^\/api\/restaurants\/([^/]+)\/menu$/);
    if (menuMatch && method === 'GET') {
      const user = requireUser(req);
      const q = Object.fromEntries(url.searchParams);
      return sendJson(res, 200, callTool(user, 'get_menu', {
        restaurant_id: menuMatch[1], query: q.query,
        veg_only: q.veg_only === 'true', safe_only: q.safe_only === 'true',
        max_price: q.max_price ? Number(q.max_price) : undefined,
      }));
    }
    if (path === '/api/cart' && method === 'GET') {
      return sendJson(res, 200, callTool(requireUser(req), 'view_cart', {}));
    }
    if (path === '/api/cart/items' && method === 'POST') {
      const user = requireUser(req);
      return sendJson(res, 200, callTool(user, 'add_to_cart', await readBody(req)));
    }
    const cartItemMatch = path.match(/^\/api\/cart\/items\/([^/]+)$/);
    if (cartItemMatch && method === 'PUT') {
      const user = requireUser(req);
      const b = await readBody(req);
      return sendJson(res, 200, update_cart_item(user, cartItemMatch[1], Number(b.quantity)));
    }
    if (path === '/api/cart' && method === 'DELETE') {
      return sendJson(res, 200, clear_cart(requireUser(req)));
    }
    if (path === '/api/orders/preview' && method === 'POST') {
      return sendJson(res, 200, callTool(requireUser(req), 'preview_order', {}));
    }
    if (path === '/api/orders' && method === 'POST') {
      const user = requireUser(req);
      return sendJson(res, 201, callTool(user, 'place_order', await readBody(req)));
    }
    const orderMatch = path.match(/^\/api\/orders\/([^/]+)$/);
    if (orderMatch && method === 'GET') {
      return sendJson(res, 200, callTool(requireUser(req), 'track_order', { order_id: orderMatch[1] }));
    }

    /* ---- Genie chat: SSE streaming by default, JSON with ?stream=false ---- */
    if (path === '/api/chat' && method === 'POST') {
      const user = requireUser(req);
      const b = await readBody(req);
      const message = String(b.message || '').trim();
      if (!message) throw new ApiError('EMPTY_MESSAGE', 'message is required');
      if (url.searchParams.get('stream') === 'false') {
        const events = [];
        const result = await handleMessage(user, message, (type, data) => events.push({ type, data }));
        return sendJson(res, 200, { ...result, events });
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive',
      });
      const emit = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
      const result = await handleMessage(user, message, emit);
      // Stream the reply in small chunks so the UI feels alive.
      for (const chunk of result.reply.split(/(?<=\s)/)) {
        emit('token', { text: chunk });
        await new Promise((r) => setTimeout(r, 8));
      }
      emit('cart', { cart: result.cart });
      emit('done', { reply: result.reply, order: result.order || null });
      return res.end();
    }

    return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `No route ${method} ${path}` } });
  } catch (err) {
    if (err instanceof ApiError) return sendJson(res, err.status, err.toJSON());
    console.error(err);
    return sendJson(res, 500, { error: { code: 'INTERNAL', message: 'Internal error' } });
  }
}

module.exports = { route };

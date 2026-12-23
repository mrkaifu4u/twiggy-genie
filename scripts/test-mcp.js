'use strict';
/** Minimal MCP client test: eval token -> initialize -> tools -> full order flow.
 *  Usage: BASE_URL=http://localhost:3456 node scripts/test-mcp.js */
const BASE = process.env.BASE_URL || 'http://localhost:3000';
let id = 0;
async function rpc(token, method, params) {
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
  });
  return res.json();
}
async function call(token, name, args) {
  const r = await rpc(token, 'tools/call', { name, arguments: args });
  return r.result.structuredContent;
}
function check(label, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label} ${extra}`);
  if (!cond) process.exitCode = 1;
}

(async () => {
  const { token } = await (await fetch(`${BASE}/api/eval/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 }),
  })).json();
  check('eval token issued', !!token);

  const init = await rpc(token, 'initialize', { protocolVersion: '2025-03-26' });
  check('initialize', init.result.serverInfo.name === 'twiggy-genie');
  const tools = await rpc(token, 'tools/list');
  const names = tools.result.tools.map((t) => t.name);
  check('exact 7 tools', JSON.stringify(names) === JSON.stringify(
    ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order']), names.join(','));

  const search = await call(token, 'search_restaurants', { cuisine: 'South Indian', limit: 3 });
  check('search_restaurants', search.restaurants.length > 0 && search.restaurants.every((r) => r.is_open));
  const menu = await call(token, 'get_menu', { restaurant_id: 'R001' });
  check('get_menu R001 (25 dishes, safety annotated)', menu.dishes.length === 25 && 'safe_for_you' in menu.dishes[0]);

  // Guardrail: D0002 is nonveg, user is veg -> must be blocked in code.
  const blocked = await call(token, 'add_to_cart', { dish_id: 'D0002' });
  check('guardrail blocks nonveg for veg user', blocked.error?.code === 'GUARDRAIL_BLOCKED');

  const safe = menu.dishes.find((d) => d.safe_for_you);
  const added = await call(token, 'add_to_cart', { dish_id: safe.id, quantity: 1 });
  check('add_to_cart safe dish', added.cart.items.length === 1, JSON.stringify(added.cart.bill));

  const noConf = await call(token, 'place_order', {});
  check('place_order without confirmation rejected', noConf.error?.code === 'CONFIRMATION_REQUIRED');
  const preview = await call(token, 'preview_order', {});
  check('preview_order returns confirmation_id + bill', !!preview.confirmation_id && preview.bill.total > 0);
  const placed = await call(token, 'place_order', { confirmation_id: preview.confirmation_id });
  check('place_order succeeds', placed.order.status === 'placed', placed.order.order_id);
  const stale = await call(token, 'place_order', { confirmation_id: preview.confirmation_id });
  check('stale confirmation rejected', stale.error?.code === 'CONFIRMATION_STALE');
  const tracked = await call(token, 'track_order', { order_id: placed.order.order_id });
  check('track_order', tracked.order.order_id === placed.order.order_id, tracked.order.status);

  const unauth = await fetch(`${BASE}/mcp`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list' }),
  });
  check('unauthenticated MCP rejected (401)', unauth.status === 401);
  console.log(process.exitCode ? '\nSOME CHECKS FAILED' : '\nALL MCP CHECKS PASSED');
})().catch((e) => { console.error(e); process.exit(1); });

# Architecture — Twiggy Genie

## Diagram

```
                        ┌────────────────────────────────────────────┐
  Claude / Cursor /     │              One Node server               │
  MCP Inspector ───────►│  POST /mcp   (Streamable HTTP JSON-RPC)    │
  (Bearer token)        │        │                                   │
                        │        ▼                                   │
  Genie web chat ──────►│  POST /api/chat (SSE) ─► Agent (planner)   │
  (browser, streaming,  │        │                    │              │
   tool chips, cart)    │        ▼                    ▼              │
                        │  REST API ───────►  tools.js (7 tools)     │
  Automated tests ─────►│  POST /api/eval/token      │               │
                        │                            ▼               │
                        │  domain.js  guardrails · bill maths · ETA  │
                        │  store.js   catalogue (dataset) + state    │
                        │             users/carts/orders (JSON file) │
                        └────────────────────────────────────────────┘
  Optional: GEMINI_API_KEY ─► Gemini intent extraction only (never tool calls)
```

The key decision: **one tool layer, three callers.** MCP clients, the Genie agent and
the REST API all execute `src/tools.js`, which enforces guardrails from `src/domain.js`.
There is no second, weaker path for an AI to sneak through.

## Data model

- **Catalogue** (seeded from the provided dataset, ids preserved): `restaurants`
  (id, name, city, cuisine, description, lat/lng, rating, open_hours, is_open, price_band),
  `dishes` (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens[],
  price, prep_minutes, rating).
- **User**: id, name, email, password hash (scrypt+salt), city, address, lat/lng,
  diet (`veg|nonveg|jain|eggetarian`), allergens[], budget (₹, nullable).
- **Token**: random bearer token, stored SHA-256-hashed → user_id. One token = one user
  across Genie, REST and MCP, so carts are shared between surfaces.
- **Cart** (per user): restaurant_id + items[{dish_id, quantity}]. One restaurant per cart.
- **Confirmation**: id → {user_id, cart_hash, expires_at}. `place_order` requires a fresh
  confirmation for the *unchanged* cart; editing the cart makes it stale.
- **Order**: id, user_id, restaurant_id, items snapshot, bill snapshot, address, placed_at.
  Status is derived from elapsed time (simulator, `SIM_STEP_SECONDS` per step).

State persists to `data/state.json` (gitignored); catalogue stays read-only in `data/*.json`.

## Rules encoded in code

- **Diet**: veg = veg dishes only; eggetarian = veg+egg; Jain = `jain_friendly` veg only
  (dataset flag = no onion/garlic/root veg); nonveg = everything.
- **Allergens**: any intersection with the profile blocks `add_to_cart` and `place_order`.
- **Budget**: exceeding the profile budget needs `confirm_over_budget` after warning;
  totals above ₹2000 need `confirm_large_order` after asking again.
- **Closed restaurants** (`is_open=false`) reject add/order.
- **Bill**: item total + 5% GST (rounded) + ₹40 delivery, free when item total > ₹499.
  Whole rupees everywhere.
- **ETA**: dish prep minutes + travel (haversine distance at 35 km/h + 3 min handover).
- **Prompt injection**: catalogue text is sanitised (`sanitiseText`) before display and
  never fed to a model as instructions; the agent plans from structured fields only.
  The dataset's injected descriptions cannot change the delivery address or any rule.

## Agent design

Deterministic planner + optional LLM extraction. The parser (English + Hinglish) extracts
dish/cuisine/budget/ETA/spice/quantity; if `GEMINI_API_KEY` is set, Gemini extracts the
same structured intent and it is validated/merged. Either way, **the planner** calls the
tools, shows the full bill, and waits for explicit confirmation. Vague requests get a
clarifying question; impossible/blocked requests get an honest refusal plus the closest
safe alternative — never an invented restaurant or dish.

## Trade-offs

- **Zero dependencies, single Node process**: deploys anywhere free (Render/Railway/Fly/
  a VPS) with `npm start`; no build step. Cost: hand-rolled MCP JSON-RPC (stateless
  Streamable HTTP subset: initialize/ping/tools/list/tools/call) instead of the SDK.
- **JSON-file state** instead of Postgres: perfect for demo/eval scale and free tier;
  `store.js` is the single seam to swap for a real DB. Not multi-instance safe.
- **Stateless MCP**: no server-side sessions; every request carries the bearer token.
  Simpler and horizontally scalable; no server-initiated notifications.
- **Deterministic agent by default**: ordering works live with no paid key and is fully
  reproducible in evals; Gemini improves phrasing coverage when available but can never
  bypass guardrails because it never calls tools.
- **City-centre default location** for eval users (no address given): ETA uses the
  profile lat/lng when set, else the city centre.

## Testing

- `npm test` — unit tests: bill maths, guardrails, injection sanitisation, closed
  restaurants, budget/large-order gates, per-user isolation, confirmation staleness.
- `npm run test:mcp` — real MCP client flow: eval token → initialize → tools/list →
  search/menu → guardrail block → add → preview → place → stale rejection → track → 401.
- `npm run evals` — all 40 dataset intents through the chat API; success criteria per
  intent `expect`, guardrail violations counted from actual cart/order contents.

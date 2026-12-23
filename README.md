# Twiggy Genie 🧞

**Order food from any AI assistant, over MCP.** One backend, three surfaces:

1. **Commerce API** — restaurants, menus, carts, orders, status simulator
2. **Remote MCP server** (Streamable HTTP, per-user bearer auth) — Claude, Cursor, MCP Inspector or any MCP client can order for you
3. **Genie web chat** — streaming replies, visible tool calls, live cart panel

All three share the same cart, rules and guardrails. Guardrails are enforced **in code**
(`src/domain.js` + `src/tools.js`), not in a prompt: an external AI literally cannot add an
allergen dish, break a Jain/veg diet, silently exceed your budget, order from a closed
restaurant, or place an order without a confirmed bill.

Built for India AI Open Round 2 (AI Engineer, Build) by Mohamad Kaifoddin.
Dataset: 120 restaurants / 3,000 dishes / 40 intents in `data/` (ids preserved).

## Run it

Zero dependencies — just Node ≥ 18.

```bash
npm start            # http://localhost:3000  (Genie chat UI)
npm test             # unit tests (guardrails, bill maths, isolation, confirmation)
npm run evals        # all 40 dataset intents end-to-end -> evals/RESULTS.md
npm run test:mcp     # MCP client flow test (needs a running server; BASE_URL to override)
```

Copy `.env.example` to `.env` to configure `PORT`, `SIM_STEP_SECONDS`, and optionally
`GEMINI_API_KEY`. **No key is required**: without one, Genie uses its built-in
English+Hinglish parser and the full ordering flow works. With a Gemini key, Gemini only
extracts structured intent (dish/cuisine/budget) — tool execution and guardrails stay in code.

## Test logins

| Email | Password | Profile |
|---|---|---|
| demo@twiggy.local | demo1234 | veg, peanut allergy, Hyderabad, budget ₹500 |
| jain@twiggy.local | demo1234 | Jain, Mumbai, budget ₹600 |
| nonveg@twiggy.local | demo1234 | non-veg, shellfish allergy, Bengaluru, budget ₹800 |

Or sign up in the UI. Try: `spicy veg under 300`, `chicken biryani for two`,
`light jain lunch`, `dessert under 150`, `make it two`, `track my order`.

## Connect an MCP client

1. Get a token:
   ```bash
   curl -X POST localhost:3000/api/eval/token -H 'Content-Type: application/json' \
     -d '{"diet":"veg","allergens":["peanut"],"city":"Hyderabad","budget":500}'
   # -> {"token":"tg_...","user":{...}}
   ```
   (or signup/login via `/api/auth/*` and use that token; the web UI also has a
   "Copy my MCP token" button.)
2. Point your client at `POST /mcp` with header `Authorization: Bearer <token>`.
   - **MCP Inspector:** `npx @modelcontextprotocol/inspector`, transport *Streamable HTTP*,
     URL `http://localhost:3000/mcp`, add the Authorization header.
   - **Claude / Cursor:** add a remote MCP server with that URL + header.
3. Tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`,
   `preview_order` (returns `confirmation_id`), `place_order` (requires it),
   `track_order`. Money is whole rupees; errors are structured
   (`GUARDRAIL_BLOCKED`, `BUDGET_EXCEEDED`, `RESTAURANT_CLOSED`, `CONFIRMATION_STALE`, …).

Same token = same user = same cart in Genie and in your AI assistant. Add something in
Claude, see it in the Genie cart panel.

## Feature status (M1–M6)

- **M1 Auth & profile** ✅ signup/login (scrypt-hashed passwords), profile with address,
  diet (veg/nonveg/jain/eggetarian), allergens, budget; per-user isolation for carts/orders/tokens.
- **M2 Commerce** ✅ search filters (cuisine, veg, price band, rating, ETA = prep + travel
  from lat/lng), cart maths (item total + 5% GST + ₹40 delivery, free above ₹499),
  order lifecycle placed→confirmed→preparing→on_the_way→delivered (~20s/step simulator),
  closed restaurants reject orders.
- **M3 MCP** ✅ Streamable HTTP JSON-RPC, per-user bearer auth, exact 7 typed tools,
  verified with the bundled MCP test client; Inspector instructions above.
- **M4 Genie agent** ✅ NL ordering (English + Hinglish) on the same tools, multi-turn edits
  (`make it two`, `remove …`), clarifying questions for vague requests, full bill +
  explicit confirmation before ordering, honest failure/alternatives when nothing matches.
- **M5 Guardrails in code** ✅ allergen/diet/Jain blocks, budget warn-and-ask, large-order
  (>₹2000) ask-again, menu/description text sanitised and treated as data (the dataset's
  prompt injections cannot change the address or rules).
- **M6 Evals** ✅ `npm run evals` runs all 40 intents end-to-end and reports task success,
  guardrail violations and avg turns. Latest: **40/40 success, 0 violations, 2.2 avg turns**
  (`evals/RESULTS.md`, detail in `evals/results.json`).

## API summary

`POST /api/auth/signup|login`, `GET|PUT /api/profile`, `GET /api/restaurants`,
`GET /api/restaurants/:id/menu`, `GET /api/cart`, `POST /api/cart/items`,
`PUT /api/cart/items/:dishId`, `DELETE /api/cart`, `POST /api/orders/preview`,
`POST /api/orders`, `GET /api/orders/:id`, `POST /api/chat` (SSE streaming;
`?stream=false` for JSON), `POST /api/eval/token`, `POST /mcp`, `GET /api/health`.

## AI-usage log

- Built with an AI coding assistant (Muse) pair-programming: architecture, implementation,
  tests and evals were generated and iterated locally; every claim above was verified by
  running the server, the MCP test client, unit tests and the 40-intent eval suite.
- Runtime AI is optional: Gemini (free tier) for intent extraction when `GEMINI_API_KEY`
  is set; otherwise the deterministic parser. No paid keys are needed to run or judge this.
- No secrets in the repo; `.env` is gitignored, `.env.example` documents the variables.

See `ARCHITECTURE.md` for the diagram, data model and trade-offs.

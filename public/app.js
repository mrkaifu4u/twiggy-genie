'use strict';
let token = localStorage.getItem('tg_token') || null;
let user = null;
const $ = (id) => document.getElementById(id);
$('mcpUrl').textContent = `${location.origin}/mcp`;

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message || `HTTP ${res.status}`);
  return data;
}

function addMsg(text, who) {
  const div = document.createElement('div');
  div.className = `msg ${who}`;
  div.textContent = text;
  $('messages').appendChild(div);
  $('messages').scrollTop = $('messages').scrollHeight;
  return div;
}
function addToolChip(text) {
  const div = document.createElement('div');
  div.className = 'tool';
  div.textContent = text;
  $('messages').appendChild(div);
  $('messages').scrollTop = $('messages').scrollHeight;
}

function renderCart(cart) {
  const panel = $('cartPanel');
  if (!cart || !cart.items.length) { panel.innerHTML = 'Cart is empty.'; return; }
  const b = cart.bill;
  panel.innerHTML =
    `<div class="muted">${cart.restaurant ? cart.restaurant.name : ''}</div>` +
    cart.items.map((i) => `<div class="cart-item"><span>${i.name} ×${i.quantity}</span><span>₹${i.line_total}</span></div>`).join('') +
    `<div class="bill">
       <div><span>Item total</span><span>₹${b.item_total}</span></div>
       <div><span>GST (5%)</span><span>₹${b.gst}</span></div>
       <div><span>Delivery</span><span>${b.delivery_fee === 0 ? 'FREE' : '₹' + b.delivery_fee}</span></div>
       <div class="total"><span>Total</span><span>₹${b.total}</span></div>
       ${cart.over_budget ? '<div class="error">⚠️ Over your budget</div>' : ''}
     </div>`;
}

function renderProfile() {
  $('profilePanel').innerHTML =
    `${user.name} · ${user.city}<br>Diet: <b>${user.diet}</b>` +
    `${user.allergens.length ? ` · Allergens: <b>${user.allergens.join(', ')}</b>` : ''}` +
    `${user.budget ? ` · Budget: <b>₹${user.budget}</b>` : ''}<br>${user.address}`;
  $('dietSel').value = user.diet;
  $('budgetInput').value = user.budget || '';
  $('userChip').textContent = `${user.name} · ${user.diet} · ${user.city}`;
  $('userChip').classList.remove('hidden');
}

async function enterApp() {
  const data = await api('/api/profile');
  user = data.user;
  $('authCard').classList.add('hidden');
  $('app').classList.remove('hidden');
  renderProfile();
  renderCart((await api('/api/cart')).cart);
  if (!$('messages').children.length) {
    addMsg(`Hi ${user.name.split(' ')[0]}! Main Genie hoon 🧞 Bolo, kya khana hai? ` +
      `Main aapke diet (${user.diet})${user.allergens.length ? `, allergens (${user.allergens.join(', ')})` : ''}` +
      `${user.budget ? ` aur budget (₹${user.budget})` : ''} ka khayal rakhunga — code mein, sirf prompt mein nahi.`, 'genie');
  }
}

async function auth(path) {
  $('authError').textContent = '';
  try {
    const data = await api(path, {
      method: 'POST',
      body: JSON.stringify({ email: $('email').value, password: $('password').value, name: 'Genie User', city: 'Hyderabad', diet: 'veg', budget: 500 }),
    });
    token = data.token;
    localStorage.setItem('tg_token', token);
    await enterApp();
  } catch (err) { $('authError').textContent = err.message; }
}
$('loginBtn').onclick = () => auth('/api/auth/login');
$('signupBtn').onclick = () => auth('/api/auth/signup');
$('copyTokenBtn').onclick = () => navigator.clipboard.writeText(token).then(() => addToolChip('🔌 MCP token copied'));
$('profileBtn').onclick = async () => {
  const data = await api('/api/profile', {
    method: 'PUT',
    body: JSON.stringify({ diet: $('dietSel').value, budget: $('budgetInput').value ? Number($('budgetInput').value) : null }),
  });
  user = data.user;
  renderProfile();
  addToolChip('👤 profile updated — guardrails now use the new settings');
};

document.querySelectorAll('.suggestions button').forEach((b) => {
  b.onclick = () => { $('chatInput').value = b.dataset.msg; $('chatForm').requestSubmit(); };
});

$('chatForm').onsubmit = async (e) => {
  e.preventDefault();
  const message = $('chatInput').value.trim();
  if (!message) return;
  $('chatInput').value = '';
  addMsg(message, 'user');
  const bubble = addMsg('', 'genie');
  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ message }),
    });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop();
      for (const part of parts) {
        const event = (part.match(/event: (.+)/) || [])[1];
        const dataLine = (part.match(/data: (.+)/s) || [])[1];
        if (!dataLine) continue;
        const data = JSON.parse(dataLine);
        if (event === 'tool_call') addToolChip(`🔧 ${data.name}(${JSON.stringify(data.args)})`);
        if (event === 'tool_result') addToolChip(data.ok ? `✅ ${data.name}` : `⛔ ${data.name}: ${data.error.code}`);
        if (event === 'token') { bubble.textContent += data.text; $('messages').scrollTop = $('messages').scrollHeight; }
        if (event === 'cart') renderCart(data.cart);
        if (event === 'done' && data.order) {
          addToolChip(`📦 order ${data.order.order_id}: ${data.order.status}`);
        }
      }
    }
  } catch (err) {
    bubble.textContent = `⚠️ ${err.message}`;
  }
};

if (token) enterApp().catch(() => { localStorage.removeItem('tg_token'); token = null; });

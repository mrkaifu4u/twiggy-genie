'use strict';
/**
 * Data layer: catalogue seeded from the provided dataset (ids preserved),
 * plus users / carts / orders / confirmations in a JSON state file.
 * Clean model, no external DB dependency — swap this module for Postgres
 * later without touching tools/agent/api.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { CITY_CENTERS, normaliseDiet, normaliseAllergens } = require('./domain');

const DATA_DIR = path.join(__dirname, '..', 'data');
const restaurants = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'restaurants.json'), 'utf8'));
const dishes = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'dishes.json'), 'utf8'));
const restaurantById = new Map(restaurants.map((r) => [r.id, r]));
const dishById = new Map(dishes.map((d) => [d.id, d]));
const dishesByRestaurant = new Map();
for (const d of dishes) {
  if (!dishesByRestaurant.has(d.restaurant_id)) dishesByRestaurant.set(d.restaurant_id, []);
  dishesByRestaurant.get(d.restaurant_id).push(d);
}

const STATE_FILE = process.env.STATE_FILE || path.join(DATA_DIR, 'state.json');
let state = { users: [], tokens: {}, carts: {}, orders: [], confirmations: {} };
try {
  if (fs.existsSync(STATE_FILE)) state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) };
} catch { /* start fresh on corrupt state */ }

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 1)); } catch { /* read-only fs: in-memory still works */ }
  }, 50);
}

const id = (prefix) => `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(password, salt, 64).toString('hex') };
}
function verifyPassword(password, user) {
  if (!user.password_hash) return false;
  const { hash } = hashPassword(password, user.password_salt);
  return crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(user.password_hash));
}

function publicUser(u) {
  return {
    id: u.id, name: u.name, email: u.email, city: u.city, address: u.address,
    diet: u.diet, allergens: u.allergens, budget: u.budget,
  };
}

function createUser({ name, email, password, city, address, diet, allergens, budget }) {
  const center = CITY_CENTERS[city] || CITY_CENTERS.Hyderabad;
  const user = {
    id: id('usr'),
    name: name || 'Genie User',
    email: email || null,
    city: city || 'Hyderabad',
    address: address || `${city || 'Hyderabad'} (city centre)`,
    lat: center.lat, lng: center.lng,
    diet: normaliseDiet(diet) || 'nonveg',
    allergens: normaliseAllergens(allergens),
    budget: budget != null ? Math.round(Number(budget)) : null,
    created_at: Date.now(),
  };
  if (password) {
    const { salt, hash } = hashPassword(password);
    user.password_salt = salt;
    user.password_hash = hash;
  }
  state.users.push(user);
  save();
  return user;
}

function issueToken(user) {
  const token = `tg_${crypto.randomBytes(24).toString('hex')}`;
  state.tokens[hashToken(token)] = user.id;
  save();
  return token;
}

function userForToken(token) {
  if (!token) return null;
  const userId = state.tokens[hashToken(token)];
  return state.users.find((u) => u.id === userId) || null;
}

function userByEmail(email) {
  return state.users.find((u) => u.email && u.email.toLowerCase() === String(email).toLowerCase()) || null;
}

function cartFor(userId) {
  if (!state.carts[userId]) state.carts[userId] = { restaurant_id: null, items: [] };
  return state.carts[userId];
}

function seedDemoUsers() {
  const demos = [
    { name: 'Demo Veg', email: 'demo@twiggy.local', password: 'demo1234', city: 'Hyderabad', address: 'Ameerpet, Hyderabad', diet: 'veg', allergens: ['peanut'], budget: 500 },
    { name: 'Demo Jain', email: 'jain@twiggy.local', password: 'demo1234', city: 'Mumbai', address: 'Andheri West, Mumbai', diet: 'jain', allergens: [], budget: 600 },
    { name: 'Demo Nonveg', email: 'nonveg@twiggy.local', password: 'demo1234', city: 'Bengaluru', address: 'Koramangala, Bengaluru', diet: 'nonveg', allergens: ['shellfish'], budget: 800 },
  ];
  for (const d of demos) if (!userByEmail(d.email)) createUser(d);
}
seedDemoUsers();

module.exports = {
  restaurants, dishes, restaurantById, dishById, dishesByRestaurant,
  state, save, id, createUser, issueToken, userForToken, userByEmail,
  verifyPassword, publicUser, cartFor,
};

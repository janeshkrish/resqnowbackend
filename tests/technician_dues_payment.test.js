import assert from 'node:assert/strict';
import { after, beforeEach, mock, test } from 'node:test';
import crypto from 'node:crypto';
import mysql from 'mysql2/promise';
import Razorpay from 'razorpay';

// Platform dues were cleared for any valid Razorpay signature: one from another order, or the same
// one again. A dues payment must belong to this technician's saved dues checkout, be captured for
// the saved amount, count once, and settle only the dues that checkout listed.
const TECH = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';
const SECRET = 'dues-test-secret';
Object.assign(process.env, { NODE_ENV: 'test', DB_MIGRATION_MODE: 'off', DB_HOST: 'simulated.invalid', DB_USER: 'fixture',
  DB_PASSWORD: 'fixture', DB_NAME: 'fixture', JWT_SECRET: 'fixture-secret', RAZORPAY_KEY_ID: 'rzp_test_fixture', RAZORPAY_KEY_SECRET: SECRET });

let state;
const copy = (value) => structuredClone(value);
const cashDue = (id, technician_id, platform_fee) => ({ id, technician_id, platform_fee, is_settled: 0 });
const unsettled = (technicianId) => state.payments.filter((row) => row.technician_id === technicianId && !row.is_settled);
const total = (rows) => rows.reduce((sum, row) => sum + row.platform_fee, 0);
const run = async (sql, args = []) => {
  if (/INSERT INTO account_payment_orders/.test(sql)) {
    const columns = sql.match(/account_payment_orders\s*\(([^)]+)\)/s)[1].split(',').map((name) => name.trim());
    state.orders.push(Object.fromEntries(columns.map((name, i) => [name, args[i]])));
    return [{ affectedRows: 1 }];
  }
  if (/UPDATE account_payment_orders/.test(sql)) {
    const row = state.orders.find((item) => item.id === args.at(-1));
    Object.assign(row, { razorpay_payment_id: args[0], status: 'completed' });
    return [{ affectedRows: 1 }];
  }
  if (/FROM account_payment_orders/.test(sql)) return [copy(state.orders.filter((row) => row.razorpay_order_id === args[0]))];
  if (/UPDATE payments/.test(sql)) {
    const hit = state.payments.filter((row) => args.includes(row.technician_id) && !row.is_settled && (!/p\.id IN/.test(sql) || args.includes(row.id)));
    hit.forEach((row) => { row.is_settled = 1; });
    return [{ affectedRows: hit.length }];
  }
  if (/UPDATE technician_dues/.test(sql)) {
    const hit = state.dues.filter((row) => args.includes(row.technician_id) && row.status === 'pending' && (!/id IN/.test(sql) || args.includes(row.id)));
    hit.forEach((row) => { row.status = 'paid'; });
    return [{ affectedRows: hit.length }];
  }
  if (/FROM payments p/.test(sql)) return [/SUM\(/.test(sql) ? [{ total: total(unsettled(args[0])) }] : copy(unsettled(args[0]))];
  if (/FROM technician_dues/.test(sql)) {
    const rows = state.dues.filter((row) => row.technician_id === args[0] && row.status === 'pending');
    return [/SUM\(/.test(sql) ? [{ total: rows.reduce((sum, row) => sum + row.amount, 0) }] : copy(rows)];
  }
  if (/FROM technicians WHERE id/.test(sql)) return [[{ id: args[0], registration_payment_status: 'completed' }]];
  return [[]];
};
const connection = { query: run, execute: run, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} };
const driver = mock.method(mysql, 'createPool', () => ({ query: run, execute: run, end: async () => {}, getConnection: async () => connection }));
const gateway = mock.method(Razorpay.prototype, 'addResources', function () {
  this.orders = {
    create: async (options) => { const order = { id: `order_${Object.keys(state.remote).length + 1}`, ...copy(options), status: 'created', amount_paid: 0, amount_due: options.amount }; state.remote[order.id] = order; return copy(order); },
    fetch: async (id) => copy(state.remote[id]),
  };
  this.payments = { fetch: async (id) => copy(state.captures[id]) };
});
const quiet = ['error', 'warn', 'log'].map((level) => mock.method(console, level, () => {}));
const db = await import('../db.js');
const { default: router } = await import('../routes/technicians.js');
after(async () => { await db.closePool(); [driver, gateway, ...quiet].forEach((item) => item.mock.restore()); });
beforeEach(() => { state = { orders: [], remote: {}, captures: {}, dues: [], payments: [cashDue('p1', TECH, 60), cashDue('p9', OTHER, 45)] }; });

async function call(path, body = {}, technicianId = TECH) {
  const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
  await router.stack.find((layer) => layer.route?.path === path && layer.route.methods.post).route.stack.at(-1).handle({ body, technicianId, headers: {}, get: () => undefined }, res);
  return res;
}
/** The customer-side of a checkout: Razorpay captures the money and signs the pair. */
function pay(orderId, paymentId = `pay_${orderId}`) {
  const order = state.remote[orderId];
  Object.assign(order, { status: 'paid', amount_paid: order.amount, amount_due: 0 });
  state.captures[paymentId] = { id: paymentId, order_id: orderId, amount: order.amount, currency: order.currency, status: 'captured', captured: true, amount_refunded: 0, refund_status: null };
  return signed(orderId, paymentId);
}
const signed = (orderId, paymentId) => ({ razorpay_order_id: orderId, razorpay_payment_id: paymentId,
  razorpay_signature: crypto.createHmac('sha256', SECRET).update(`${orderId}|${paymentId}`).digest('hex') });

for (const [orderPath, verifyPath] of [['/me/pay-dues/order', '/me/pay-dues/verify'], ['/me/pay-dues', '/me/verify-dues']]) {
  test(`${verifyPath}: a signature from an unrelated order clears nothing`, async () => {
    const answer = await call(verifyPath, signed('order_someBooking', 'pay_someBooking'));
    assert.equal(answer.statusCode, 409, JSON.stringify(answer.body));
    assert.equal(total(unsettled(TECH)), 60);
  });

  test(`${verifyPath}: paying the dues checkout clears those dues`, async () => {
    const order = (await call(orderPath)).body;
    assert.equal(order.amount, 6000);
    const answer = await call(verifyPath, pay(order.id));
    assert.equal(answer.statusCode, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.success, true);
    assert.equal(answer.body.financials.pending_dues, 0);
    assert.equal(total(unsettled(OTHER)), 45, "another technician's dues are untouched");
  });

  test(`${verifyPath}: the same payment does not clear later dues`, async () => {
    const proof = pay((await call(orderPath)).body.id);
    await call(verifyPath, proof);
    state.payments.push(cashDue('p2', TECH, 80));
    const again = await call(verifyPath, proof);
    assert.equal(again.statusCode, 200, 'a repeated confirmation of a finished payment is harmless');
    assert.equal(again.body.financials.pending_dues, 80);
  });

  test(`${verifyPath}: another technician cannot use the payment`, async () => {
    const answer = await call(verifyPath, pay((await call(orderPath)).body.id), OTHER);
    assert.equal(answer.statusCode, 409);
    assert.equal(total(unsettled(OTHER)), 45);
  });

  test(`${verifyPath}: dues added after the checkout opened stay due`, async () => {
    const order = (await call(orderPath)).body;
    state.payments.push(cashDue('p2', TECH, 80));
    const answer = await call(verifyPath, pay(order.id));
    assert.equal(answer.body.financials.pending_dues, 80);
  });

  test(`${verifyPath}: an order that was never paid clears nothing`, async () => {
    const order = (await call(orderPath)).body;
    state.captures.pay_open = { id: 'pay_open', order_id: order.id, amount: order.amount, currency: 'INR', status: 'created', captured: false, amount_refunded: 0 };
    const answer = await call(verifyPath, signed(order.id, 'pay_open'));
    assert.equal(answer.statusCode, 409);
    assert.equal(total(unsettled(TECH)), 60);
  });

  test(`${verifyPath}: a wrong signature is refused`, async () => {
    const order = (await call(orderPath)).body;
    const answer = await call(verifyPath, { ...pay(order.id), razorpay_signature: 'f'.repeat(64) });
    assert.equal(answer.statusCode, 400);
    assert.equal(total(unsettled(TECH)), 60);
  });
}

test('older dues kept only in technician_dues are cleared by their own payment', async () => {
  state.payments = [];
  state.dues = [{ id: 'd1', technician_id: TECH, amount: 25, status: 'pending' }];
  const order = (await call('/me/pay-dues/order')).body;
  state.dues.push({ id: 'd2', technician_id: TECH, amount: 10, status: 'pending' });
  const answer = await call('/me/pay-dues/verify', pay(order.id));
  assert.equal(answer.body.financials.pending_dues, 10);
});

test('dues under ₹1 are refused before Razorpay, and an order carries the key the app must open it with', async () => {
  state.payments = [cashDue('p1', TECH, 0.4)];
  const small = await call('/me/pay-dues/order');
  assert.equal(small.statusCode, 400);
  assert.equal(small.body.code, 'DUES_BELOW_MINIMUM');
  assert.deepEqual(state.remote, {}, 'Razorpay was not asked');
  state.payments = [cashDue('p1', TECH, 60)];
  assert.equal((await call('/me/pay-dues')).body.key_id, process.env.RAZORPAY_KEY_ID);
});

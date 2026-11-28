const assert = require('node:assert/strict');
const { test } = require('node:test');
const coupons = require('../lib/coupons');
const invoice = require('../lib/invoice');
const ledger = require('../lib/ledger');
const orders = require('../lib/orders');
const pricing = require('../lib/pricing');
const reports = require('../lib/reports');

function recordOrder(db, items, code, customerId) {
  const coupon = coupons.normalizeCode(code);
  const totals = pricing.computeTotals(items, coupon);
  if (customerId) {
    assert.equal(ledger.chargeOrderToKhata(db, customerId, totals.total).ok, true);
  }
  return orders.add(db, {
    ...totals,
    items,
    coupon,
    customerId,
    paymentMode: customerId ? 'khata' : 'cash',
    date: '2021-11-15'
  });
}

test('default-rate order without a coupon matches the printable invoice', () => {
  const db = { nextOrderId: 1, orders: [] };
  const order = recordOrder(db, [{ name: 'Tea', price: 50, qty: 2 }]);

  assert.equal(order.total, 118);
  assert.deepEqual(invoice.computeInvoiceFigures(order), {
    subtotal: 100,
    discount: 0,
    tax: 18,
    cgst: 9,
    sgst: 9,
    total: 118,
    rows: [
      { name: 'Tea', sku: '-', hsn: '-', qty: 2, price: 50, gstPercent: 18, line: 100, lineTax: 18 }
    ]
  });
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
  assert.equal(reports.getGstReconciliation(db).rows[0].matched, true);
});

test('a mixed-slab coupon invoice matches the Khata charge and the GST report', () => {
  const items = [
    { id: 1, name: 'Rice', hsn: '1006', price: 100, qty: 2 },
    { id: 2, name: 'Ghee', hsn: '0405', price: 200, qty: 1 },
    { id: 3, name: 'Tea', hsn: '0902', price: 200, qty: 1 }
  ];
  const db = { nextOrderId: 1, orders: [], customers: [{ id: 1, name: 'Customer', creditLimit: 1000 }] };
  const billed = pricing.computeTotals(items, 'SAVE10');
  const order = recordOrder(db, items, ' save10 ', 1);

  assert.deepEqual(billed.lines.map(({ gstPercent, discount, taxable, tax }) => (
    { gstPercent, discount, taxable, tax }
  )), [
    { gstPercent: 5, discount: 20, taxable: 180, tax: 9 },
    { gstPercent: 12, discount: 20, taxable: 180, tax: 21.6 },
    { gstPercent: 18, discount: 20, taxable: 180, tax: 32.4 }
  ]);
  assert.equal(billed.cgst, 31.5);
  assert.equal(billed.sgst, 31.5);
  assert.equal(order.coupon, 'SAVE10');
  assert.equal(order.subtotal, 600);
  assert.equal(order.discount, 60);
  assert.equal(order.tax, 63);
  assert.equal(order.total, 603);
  assert.equal(db.customers[0].balance, 603);

  const { rows, ...figures } = invoice.computeInvoiceFigures(order);
  assert.deepEqual(figures, { subtotal: 600, discount: 60, tax: 63, cgst: 31.5, sgst: 31.5, total: 603 });
  assert.deepEqual(rows.map(row => [row.hsn, row.gstPercent, row.lineTax]), [
    ['1006', 5, 9], ['0405', 12, 21.6], ['0902', 18, 32.4]
  ]);

  const html = invoice.render(order);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹63\.00/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹603\.00/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
  const report = reports.getGstReconciliation(db);
  assert.equal(report.mismatchCount, 0);
  assert.equal(report.totalDelta, 0);
  assert.equal(report.rows[0].matched, true);
});

test('invoice percentage discounts honor the checkout cap', () => {
  const db = { nextOrderId: 1, orders: [] };
  const order = recordOrder(db, [{ name: 'Tea', price: 2000, qty: 1 }], 'SAVE10');

  assert.equal(order.discount, 150);
  assert.equal(order.tax, 333);
  assert.equal(order.total, 2183);

  const figures = invoice.computeInvoiceFigures(order);
  assert.equal(figures.discount, 150);
  assert.equal(figures.tax, 333);
  assert.equal(figures.total, 2183);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('invoice ignores expired and below-minimum coupon codes on stored orders', () => {
  const items = [{ name: 'Tea', price: 100, qty: 1 }];
  for (const coupon of ['DIWALI20', 'FLAT50']) {
    assert.equal(coupons.validate(coupon, 100).valid, false);
    assert.equal(pricing.computeTotals(items, coupon).discount, 0);
    const figures = invoice.computeInvoiceFigures({ items, coupon, discount: 0, tax: 18, total: 118 });
    assert.equal(figures.discount, 0, coupon);
    assert.equal(figures.total, 118, coupon);
  }
});

test('invoice uses the checkout GST treatment for fractional, zero, and whole-percent rates', () => {
  const items = [
    { name: 'Fractional rate', price: 100, qty: 1, gstRate: 0.05 },
    { name: 'Zero rate', price: 100, qty: 1, gstRate: 0 },
    { name: 'Whole percent rate', price: 100, qty: 1, gstRate: 12 }
  ];
  const billed = pricing.computeTotals(items);
  const figures = invoice.computeInvoiceFigures({ items, tax: 17, total: 317 });

  assert.deepEqual(billed.lines.map(row => [row.gstPercent, row.tax]), [[5, 5], [0, 0], [12, 12]]);
  assert.equal(billed.total, 317);
  assert.deepEqual(figures.rows.map(row => [row.gstPercent, row.lineTax]), [[5, 5], [0, 0], [12, 12]]);
  assert.equal(figures.tax, 17);
  assert.equal(figures.total, 317);
});

test('invoice GST sums the rounded line taxes and uses the checkout CGST and SGST split', () => {
  const items = ['A', 'B', 'C'].map(name => ({ name, price: 0.03, qty: 1 }));
  const billed = pricing.computeTotals(items);
  const figures = invoice.computeInvoiceFigures({ items, tax: 0.03, total: 0.12 });

  assert.equal(billed.tax, 0.03);
  assert.deepEqual([billed.cgst, billed.sgst, billed.total], [0.02, 0.01, 0.12]);
  assert.deepEqual(figures.rows.map(row => row.lineTax), [0.01, 0.01, 0.01]);
  assert.equal(figures.tax, 0.03);
  assert.deepEqual([figures.cgst, figures.sgst, figures.total], [0.02, 0.01, 0.12]);
});

test('CURRENT BEHAVIOUR: a GST-only discrepancy is flagged in the report without a printable notice', () => {
  const order = {
    id: 1,
    items: [{ name: 'Tea', price: 100, qty: 1 }],
    subtotal: 100,
    discount: 0,
    tax: 12,
    total: 118
  };
  const report = reports.getGstReconciliation({ orders: [order] });

  assert.equal(report.mismatchCount, 1);
  assert.equal(report.totalDelta, 0);
  assert.equal(report.rows[0].matched, false);
  assert.equal(report.rows[0].ledgerTax, 12);
  assert.equal(report.rows[0].invoiceTax, 18);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('printable invoice uses the billed total and GST for an HSN order', () => {
  const db = { nextOrderId: 1, orders: [] };
  const order = recordOrder(db, [{ name: 'Rice', hsn: '1006', price: 100, qty: 2 }]);
  const html = invoice.render(order);

  assert.equal(order.total, 210);
  assert.equal(order.tax, 10);
  assert.equal(html.match(/\(Total GST\)<\/td><td class="r">₹([\d.]+)/)?.[1], '10.00');
  assert.equal(html.match(/Invoice Total<\/td><td class="r">₹([\d.]+)/)?.[1], '210.00');
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('invoice preserves a recorded discount after its coupon becomes inactive', (t) => {
  const db = { nextOrderId: 1, orders: [] };
  const order = recordOrder(db, [{ name: 'Rice', hsn: '1006', price: 300, qty: 1 }], 'FLAT50');

  t.mock.method(coupons, 'getCoupon', () => null);
  const figures = invoice.computeInvoiceFigures(order);

  assert.deepEqual([figures.discount, figures.tax, figures.total], [50, 12.5, 262.5]);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

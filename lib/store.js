// Everything a landlord saves goes through here. The browser sends the records that changed;
// each field is checked, and every query is limited to the signed-in landlord's user_id.
export class Bad extends Error {}

const text = (max, label) => v => {
  v = String(v ?? '');
  if (v.length > max) throw new Bad(`${label} is too long (${max} characters at most).`);
  return v;
};
const money = label => v => {
  const n = Number(v || 0);
  if (!Number.isFinite(n) || n < 0 || n > 20_000_000) throw new Bad(`${label} must be between $0 and $20,000,000.`);
  return Math.round(n * 100);
};
const int = (lo, hi, label) => v => {
  const n = Number(v || 0);
  if (!Number.isInteger(n) || n < lo || n > hi) throw new Bad(`${label} must be a whole number from ${lo} to ${hi}.`);
  return n;
};
const date = v => {
  if (!v) return null;
  const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(v), d = m && new Date(v + 'T00:00:00Z');
  if (!m || +m[1] < 1900 || isNaN(d) || d.toISOString().slice(0, 10) !== v) throw new Bad('That date is not valid.');
  return v;
};
const bool = v => v === true;
const one = (list, label) => v => { if (!list.includes(v)) throw new Bad(`${label} is not one of the choices.`); return v; };
const id = v => { if (!/^[\w-]{1,40}$/.test(v)) throw new Bad('Bad record id.'); return v; };
const apr = v => { const n = Number(v || 0); if (!Number.isFinite(n) || n < 0 || n > 100) throw new Bad('APR must be from 0 to 100.'); return n; };
const last4 = v => { v = String(v ?? ''); if (!/^\d{0,4}$/.test(v)) throw new Bad('Enter only the last 4 digits of the loan account.'); return v; };
const year = int(1900, 2200, 'Year'), month = int(1900 * 12, 2200 * 12, 'Month');

export const CATS = ['Property tax', 'Insurance', 'Utilities', 'HOA', 'Management', 'Payment fees', 'Supplies', 'Legal and accounting', 'Other'];
const EVERY = ['One time', 'Monthly', 'Quarterly', 'Yearly'], P = text(200, 'Property');

// Parents come before children: this is also the save order, and deletes run in reverse.
const T = {
  properties: { keys: { name: v => { v = P(v).trim(); if (!v) throw new Bad('A property needs a name.'); return v; } }, f: {} },
  tenants: { keys: { id }, f: { name: text(200, 'Name'), phone: text(40, 'Phone'), email: text(254, 'Email'), prop: P, rent: money('Rent'), start: date, term: int(0, 1200, 'Term length'), bg: bool, call: bool, signed: bool, arch: bool } },
  payments: { keys: { tenant_id: id, month }, f: { amount: money('Payment'), method: text(40, 'Method') }, manual: true },
  loans: { keys: { id }, f: { prop: P, amount: money('Loan amount'), term: int(0, 100, 'Loan term in years'), apr, type: one(['Fixed', 'Fixed and ARM'], 'Loan type'), bank: text(200, 'Bank name'), acct: last4, monthly: money('Monthly payment'), from_year: year } },
  loan_years: { keys: { loan_id: id, year }, f: { amount: money('Total paid') } },
  repairs: { keys: { id }, f: { prop: P, what: text(1000, 'Details'), vendor: text(200, 'Vendor'), amount: money('Amount'), date, y: year } },
  expenses: { keys: { id }, f: { prop: P, cat: one(CATS, 'Category'), to: text(200, 'Paid to'), amount: money('Amount'), every: one(EVERY, 'How often'), date, paid: v => v == null ? null : money('Total')(v), y: year } },
};
const ORDER = Object.keys(T), q = c => `"${c}"`;

export async function saveOps(db, userId, ops) {
  if (!Array.isArray(ops) || ops.length > 5000) throw new Bad('Too many changes at once.');
  const list = ops.map(o => {
    const t = o && Object.hasOwn(T, o.t) ? T[o.t] : null;
    if (!t || !Array.isArray(o.k)) { if (o?.t === 'settings') return { fy: year(o.d?.fy) }; throw new Bad('Unknown record.'); }
    const names = Object.keys(t.keys), k = names.map((n, i) => t.keys[n](o.k[i]));
    if (o.d === null) return { t: o.t, names, k, del: true };
    const f = Object.keys(t.f);
    return { t: o.t, names, k, f, v: f.map(n => t.f[n](o.d?.[n])) };
  });
  await db.tx(async tx => {
    for (const s of list.filter(x => x.fy)) await tx.query('UPDATE users SET fy=$2 WHERE id=$1', [userId, s.fy]);
    const by = d => list.filter(x => x.t && !!x.del === d).sort((a, b) => (ORDER.indexOf(a.t) - ORDER.indexOf(b.t)) * (d ? -1 : 1));
    for (const o of by(false)) {
      const cols = ['user_id', ...o.names, ...o.f], vals = [userId, ...o.k, ...o.v];
      await tx.query(`INSERT INTO ${o.t} (${cols.map(q)}) VALUES (${cols.map((_, i) => '$' + (i + 1))})
        ON CONFLICT (${['user_id', ...o.names].map(q)}) DO ${o.f.length ? 'UPDATE SET ' + o.f.map(n => `${q(n)}=EXCLUDED.${q(n)}`) : 'NOTHING'}
        ${T[o.t].manual ? `WHERE ${o.t}.source='manual'` : ''}`, vals);
      if (o.t === 'tenants' && o.v[o.f.indexOf('arch')]) await tx.query('UPDATE tenant_pay SET autopay=false WHERE user_id=$1 AND tenant_id=$2', [userId, o.k[0]]);
    }
    for (const o of by(true)) {
      if (o.t === 'tenants' && (await tx.query('SELECT 1 FROM tenant_pay WHERE user_id=$1 AND tenant_id=$2 UNION SELECT 1 FROM stripe_payments WHERE user_id=$1 AND tenant_id=$2 UNION SELECT 1 FROM payments WHERE user_id=$1 AND tenant_id=$2 AND source=\'stripe\'', [userId, o.k[0]])).rows.length)
        throw new Bad('This tenant has online payment records, so they can be archived but not deleted. Reload the page to get them back.');
      await tx.query(`DELETE FROM ${o.t} WHERE user_id=$1 ${o.names.map((n, i) => `AND ${q(n)}=$${i + 2}`).join(' ')} ${T[o.t].manual ? "AND source='manual'" : ''}`, [userId, ...o.k]);
    }
  });
}

export const TERMS = '2027-01-01'; // change with the date on public/terms.html, and landlords are asked to agree again

export async function loadState(db, user, pay) {
  const get = async (t, cols, extra = '') => (await db.query(`SELECT ${cols} FROM ${t} WHERE user_id=$1 ${extra}`, [user.id])).rows;
  const $ = c => c / 100, by = 'ORDER BY created_at, id';
  const tenants = (await get('tenants', 'id,name,phone,email,prop,rent,start::text,term,bg,call,signed,arch', by)).map(t => ({ ...t, start: t.start || '', rent: $(t.rent), paid: {}, amts: {}, online: {}, pay: null }));
  const tm = new Map(tenants.map(t => [t.id, t]));
  for (const p of await get('payments', 'tenant_id,month,amount,method')) { const t = tm.get(p.tenant_id); t.paid[p.month] = p.method; t.amts[p.month] = $(p.amount); }
  for (const n of await get('rent_notices', 'tenant_id,month,status,sent_at', 'ORDER BY month')) tm.get(n.tenant_id).notice = { month: n.month, status: n.status, at: n.sent_at };
  for (const p of await get('tenant_pay', 'tenant_id,kind,label,autopay', 'AND method IS NOT NULL')) tm.get(p.tenant_id).pay = { kind: p.kind, label: p.label, autopay: p.autopay };
  for (const p of await get('stripe_payments', 'tenant_id,month,status', 'ORDER BY created_at')) tm.get(p.tenant_id).online[p.month] = p.status;
  const loans = (await get('loans', 'id,prop,amount,term,apr,type,bank,acct,monthly,from_year', by)).map(({ from_year, ...l }) => ({ ...l, amount: $(l.amount), monthly: $(l.monthly), apr: +l.apr, from: from_year, paid: {} }));
  const lm = new Map(loans.map(l => [l.id, l]));
  for (const p of await get('loan_years', 'loan_id,year,amount')) lm.get(p.loan_id).paid[p.year] = $(p.amount);
  return {
    user: { email: user.email, name: user.name, verified: !!user.verified_at, agreed: user.terms_version === TERMS, rentEmails: user.rent_emails,
      stripe: { available: !!pay?.enabled, started: !!user.stripe_account, ready: user.stripe_ready, state: user.state, live: !!pay?.live, fee: !!pay?.feeOn } },
    data: {
      fy: user.fy, props: (await get('properties', 'name', 'ORDER BY created_at, name')).map(p => p.name), tenants, loans,
      repairs: (await get('repairs', 'id,prop,what,vendor,amount,date::text,y', by)).map(r => ({ ...r, date: r.date || '', amount: $(r.amount) })),
      expenses: (await get('expenses', 'id,prop,cat,"to",amount,every,date::text,paid,y', by)).map(r => ({ ...r, date: r.date || '', amount: $(r.amount), paid: r.paid == null ? null : $(r.paid) })),
    },
  };
}

// Every record in one file a spreadsheet can open. Text that looks like a formula is kept as text.
export function toCsv(d) {
  const cell = v => { v = Array.isArray(v) || (v && typeof v === 'object') ? '' : v === true ? 'Yes' : v === false ? 'No' : String(v ?? ''); if (/^[=+\-@\t\r]/.test(v) && !/^-?[\d.]+$/.test(v)) v = "'" + v; return `"${v.replace(/"/g, '""')}"`; };
  const table = (name, head, rows) => [[name], head, ...rows, []];
  const when = i => `${Math.floor(i / 12)}-${String(i % 12 + 1).padStart(2, '0')}`;
  return '\ufeff' + [
    ...table('Tenants', ['Name', 'Phone', 'Email', 'Property', 'Rent', 'Start', 'Term', 'Background checked', 'Intro call', 'Contract signed', 'Archived'], d.tenants.map(t => [t.name, t.phone, t.email, t.prop, t.rent, t.start, t.term, t.bg, t.call, t.signed, t.arch])),
    ...table('Rent paid', ['Tenant', 'Property', 'Month', 'Amount', 'How'], d.tenants.flatMap(t => Object.keys(t.paid).map(m => [t.name, t.prop, when(+m), t.amts[m], t.paid[m]]))),
    ...table('Loans', ['Property', 'Amount', 'Term (years)', 'APR', 'Type', 'Bank', 'Account (last 4)', 'Monthly'], d.loans.map(l => [l.prop, l.amount, l.term, l.apr, l.type, l.bank, l.acct, l.monthly])),
    ...table('Repairs', ['Property', 'Details', 'Vendor', 'Amount', 'Date', 'Year'], d.repairs.map(r => [r.prop, r.what, r.vendor, r.amount, r.date, r.y])),
    ...table('Expenses', ['Property', 'Category', 'Paid to', 'Amount', 'How often', 'Date', 'Year', 'Total typed in'], d.expenses.map(e => [e.prop, e.cat, e.to, e.amount, e.every, e.date, e.y, e.paid])),
  ].map(r => r.map(cell).join(',')).join('\r\n');
}

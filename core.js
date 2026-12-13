// Campaign rules and coupon maths. Pure functions, no DOM: runs in the browser and in `node --test`.
(function (root) {
  'use strict';

  const MEMBERS = ['爸爸', '媽媽', '姐姐', '昌哥', '妹妹'];
  const WALLETS = ['MPay', '中銀', '工銀', '大豐', '國際', '支付寶', 'UEPay', '廣發'];
  const FACES = [10, 20, 50, 100, 200]; // e-voucher face values (MOP)
  const MULTIPLE = 3; // a voucher applies once the payment reaches face × 3
  const MERCHANT = { off: 12, min: 100 }; // merchant coupon: MOP 12 off a payment of MOP 100 or more, one per payment
  const START = '2026-10-09'; // first Friday
  const END = '2026-12-17'; // last Thursday
  const DAY = 86400000;

  const toDay = key => Date.parse(`${key}T00:00:00Z`) / DAY;
  const fromDay = day => new Date(day * DAY).toISOString().slice(0, 10);
  const sum = (list, pick) => list.reduce((total, item) => total + pick(item), 0);
  const round = value => Math.round(value * 100) / 100;

  // Today's date in Macau as YYYY-MM-DD, whatever the phone's own time zone.
  function macauDate(now = new Date()) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Macau', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(now).map(part => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  }

  // Weeks run Friday to Thursday. Vouchers drawn in a week expire that Thursday 23:59.
  function week(dateKey) {
    if (dateKey < START || dateKey > END) return null;
    const index = Math.floor((toDay(dateKey) - toDay(START)) / 7);
    const end = fromDay(toDay(START) + index * 7 + 6);
    return { key: `2026R2-W${index + 1}`, end, daysLeft: toDay(end) - toDay(dateKey) };
  }

  // Every week that has started by `dateKey`, newest first.
  function weeks(dateKey) {
    const all = Math.floor((toDay(END) - toDay(START)) / 7) + 1;
    const started = dateKey < START ? 0 : Math.min(all, Math.floor((toDay(dateKey) - toDay(START)) / 7) + 1);
    return Array.from({ length: started }, (_, index) => {
      const first = toDay(START) + index * 7;
      return { key: `2026R2-W${index + 1}`, number: index + 1, start: fromDay(first), end: fromDay(first + 6) };
    }).reverse();
  }

  // The smallest payment that uses these coupons: each e-voucher needs face × 3; a merchant coupon needs MOP 100 and comes off first.
  function estimate(faces, merchant) {
    const face = sum(faces, value => value);
    const off = face + (merchant ? MERCHANT.off : 0);
    const spend = Math.max(face * MULTIPLE + (merchant ? MERCHANT.off : 0), merchant ? MERCHANT.min : 0);
    return { off, spend, pay: spend - off };
  }

  // Used coupons, one entry per payment made. `records` are stored rows, each with its `id`.
  // Amounts are the ones saved with the payment; rows saved without them get the smallest spend that fits.
  function payments(records) {
    const groups = new Map();
    for (const c of records) {
      if (!c.used || !['gov', 'merchant'].includes(c.type)) continue;
      const key = `${c.member}|${c.payment}|${c.redemption?.transactionId || c.usedAt || c.id}`;
      const group = groups.get(key) || { member: c.member, payment: c.payment, face: 0, faces: [], merchant: false, ids: [], saved: null };
      if (c.type === 'gov') { group.face += c.amount; group.faces.push(c.amount); } else group.merchant = true;
      group.ids.push(c.id);
      if (Number.isFinite(c.redemption?.actualSpendCents) && Number.isFinite(c.redemption?.actualPaidCents)) group.saved = c.redemption;
      groups.set(key, group);
    }
    return [...groups.values()].map(({ saved, ...group }) => {
      const guess = estimate(group.faces, group.merchant);
      return { ...group, off: guess.off, spend: saved ? saved.actualSpendCents / 100 : guess.spend, pay: saved ? saved.actualPaidCents / 100 : guess.pay };
    });
  }

  // E-voucher value drawn and used in `records`, and what was paid to shops and out of pocket to use it.
  function tally(records) {
    const gov = records.filter(c => c.type === 'gov');
    const paid = payments(records);
    return {
      won: sum(gov, c => c.amount), used: sum(gov.filter(c => c.used), c => c.amount),
      spend: round(sum(paid, p => p.spend)), pay: round(sum(paid, p => p.pay))
    };
  }

  // For fun: who and which wallet drew the most e-voucher value (ties go to family order), and the other prizes.
  function luck(records) {
    const gov = records.filter(c => c.type === 'gov');
    const top = (names, field) => names.map(name => ({ name, won: sum(gov.filter(c => c[field] === name), c => c.amount) }))
      .filter(entry => entry.won).sort((a, b) => b.won - a.won)[0] || null;
    const count = type => records.filter(c => c.type === type).length;
    return { member: top(MEMBERS, 'member'), wallet: top(WALLETS, 'payment'), merchant: count('merchant'), gift: count('gift') };
  }

  // What the payment app does by itself: largest voucher first, each one uses up face × 3 of the payment.
  function applied(coupons, spend) {
    let left = spend;
    return [...coupons].sort((a, b) => b.face - a.face).filter(coupon => {
      if (left < coupon.face * MULTIPLE) return false;
      left -= coupon.face * MULTIPLE;
      return true;
    });
  }

  // Unused e-vouchers grouped per wallet, in family order.
  // `coupons` is the stored map: id → { member, payment, type, amount, used }.
  // With `merchant`, wallets also carry their unused merchant coupon (and are listed even with no e-voucher).
  function wallets(coupons, { merchant = false } = {}) {
    const list = [];
    for (const member of MEMBERS) for (const payment of WALLETS) {
      const unused = Object.entries(coupons).filter(([, c]) => c.member === member && c.payment === payment && !c.used);
      const mine = unused.filter(([, c]) => c.type === 'gov').map(([id, c]) => ({ id, face: c.amount }));
      const merchantId = merchant ? (unused.find(([, c]) => c.type === 'merchant') || [null])[0] : null;
      if (!mine.length && !merchantId) continue;
      const face = sum(mine, c => c.face);
      list.push({ member, payment, coupons: mine, merchantId, face, spend: face * MULTIPLE, pay: face * (MULTIPLE - 1) });
    }
    return list;
  }

  // One payment from one wallet: the merchant coupon comes off first, then e-vouchers apply to what is left.
  function settle(wallet, spend, merchant) {
    const first = merchant ? MERCHANT.off : 0;
    const used = applied(wallet.coupons, spend - first);
    const face = sum(used, c => c.face);
    return { wallet, spend, merchant, coupons: used, face, off: face + first };
  }

  // Split a purchase of `price` across wallets so the most is taken off.
  // Each wallet pays once. Fewer payments win a tie.
  function plan(walletList, price) {
    const better = (a, b) => a.off !== b.off ? a.off > b.off : a.picks.length < b.picks.length;
    const reach = price + MULTIPLE * Math.max(...FACES); // far enough past `price` to find the next coupon
    let states = new Map([[0, { off: 0, picks: [] }]]);
    for (const wallet of walletList) {
      const options = new Map();
      for (let mask = 0; mask < 1 << wallet.coupons.length; mask++) {
        const need = MULTIPLE * sum(wallet.coupons.filter((_, i) => mask >> i & 1), c => c.face);
        const spends = [];
        if (mask) spends.push([need, false]);
        if (wallet.merchantId) spends.push([Math.max(MERCHANT.min, need + MERCHANT.off), true]);
        for (const [spend, merchant] of spends) {
          if (spend > reach) continue;
          const option = settle(wallet, spend, merchant);
          const key = `${spend}|${merchant}`;
          if (!options.has(key)) options.set(key, option);
        }
      }
      const next = new Map(states);
      for (const [spent, state] of states) for (const option of options.values()) {
        const total = spent + option.spend;
        if (total > reach) continue;
        const candidate = { off: state.off + option.off, picks: [...state.picks, option] };
        if (!next.has(total) || better(candidate, next.get(total))) next.set(total, candidate);
      }
      states = next;
    }
    let best = { off: 0, picks: [] }, bestSpent = 0;
    for (const [spent, state] of states) if (spent <= price && better(state, best)) { best = state; bestSpent = spent; }
    // The cheapest bigger purchase that takes more off.
    let next = null;
    for (const [spent, state] of states) {
      if (spent > price && state.off > best.off && (!next || spent < next.spent)) next = { spent, off: state.off };
    }

    // Whatever the coupons don't need goes on the largest payment.
    const picks = [...best.picks];
    const rest = round(price - bestSpent);
    if (picks.length && rest > 0) {
      const index = picks.reduce((at, pick, i) => (pick.spend > picks[at].spend ? i : at), 0);
      picks[index] = settle(picks[index].wallet, round(picks[index].spend + rest), picks[index].merchant);
    }
    const face = sum(picks, pick => pick.face);
    const off = sum(picks, pick => pick.off);
    const faces = walletList.flatMap(w => w.coupons.map(c => c.face));
    const least = [...faces.map(f => f * MULTIPLE), ...(walletList.some(w => w.merchantId) ? [MERCHANT.min] : [])];
    return {
      payments: picks.map(pick => ({
        member: pick.wallet.member, payment: pick.wallet.payment, merchant: pick.merchant,
        spend: pick.spend, face: pick.face, faces: pick.coupons.map(c => c.face), off: pick.off, pay: round(pick.spend - pick.off),
        ids: [...pick.coupons.map(c => c.id), ...(pick.merchant ? [pick.wallet.merchantId] : [])]
      })),
      face, // e-voucher value used
      off, // everything taken off, merchant coupons included
      pay: round(price - off), // what the family pays
      least: least.length ? Math.min(...least) : 0, // smallest price that uses anything
      exact: off > 0 && rest === 0, // every dollar of the price counts towards a coupon
      next: next ? { more: round(next.spent - price), gain: next.off - best.off } : null // buy `more` extra to take `gain` more off
    };
  }

  // A shop that only sells cash vouchers in hundreds: every checkout comes to a multiple of MOP 100, and in one
  // checkout each wallet app (MPay, 中銀…) pays once, for one family member. So a checkout uses its e-vouchers
  // exactly (spend = face × 3) when their faces add up to a multiple of 100.
  // Splits the family's unused e-vouchers into such checkouts: as much face as possible used exactly, then the
  // fewest checkouts. The rest are left over, with the cheapest checkouts that would still use them.
  const HUNDRED = 100;
  const BUDGET = 200000; // search steps; enough to finish on a family's week, and a phone stays quick if not

  function hundreds(walletList) {
    const accounts = walletList.filter(w => w.coupons.length).map((w, index) => ({ index, wallet: w, type: w.payment }));
    const sameType = type => accounts.filter(a => a.type === type).length;
    const small = [];
    for (const account of [...accounts].sort((a, b) => sameType(b.type) - sameType(a.type) || a.index - b.index)) {
      for (const coupon of [...account.wallet.coupons].sort((x, y) => y.face - x.face)) {
        if (coupon.face % HUNDRED) small.push({ account, face: coupon.face });
      }
    }

    // Upper bound: the most face that some of the vouchers left (counted per face) can use with faces adding up to
    // `target` modulo 100, as if any of them could share a checkout.
    const memo = new Map();
    const most = (count, target) => {
      const key = `${count[10]},${count[20]},${count[50]},${target}`;
      if (memo.has(key)) return memo.get(key);
      let top = -Infinity;
      for (let fifty = 0; fifty <= count[50]; fifty++) for (let twenty = 0; twenty <= count[20]; twenty++) {
        const need = (((target - 50 * fifty - 20 * twenty) % HUNDRED) + HUNDRED) % HUNDRED / 10;
        const ten = count[10] - ((count[10] - need) % 10 + 10) % 10;
        if (ten >= 0) top = Math.max(top, 50 * fifty + 20 * twenty + 10 * ten);
      }
      memo.set(key, top);
      return top;
    };

    // Checkouts are built one at a time: the first voucher not yet placed opens one (or is left over), then vouchers
    // after it join until the faces reach a multiple of 100.
    const count = { 10: 0, 20: 0, 50: 0 };
    for (const v of small) count[v.face]++;
    const taken = small.map(() => false);
    let best = { face: -1, groups: [] };
    let steps = 0;
    const closed = [];
    let open = null;
    const take = i => { taken[i] = true; count[small[i].face]--; };
    const give = i => { taken[i] = false; count[small[i].face]++; };
    (function search(face) {
      if (++steps > BUDGET) return;
      if (!open) {
        if (face + most(count, 0) < best.face || (face + most(count, 0) === best.face && closed.length >= best.groups.length)) return;
        const anchor = taken.indexOf(false);
        if (anchor < 0) {
          best = { face, groups: closed.map(g => g.map(i => small[i])) };
          return;
        }
        take(anchor);
        open = { items: [anchor], by: new Map([[small[anchor].account.type, small[anchor].account]]), face: small[anchor].face };
        search(face);
        open = null;
        search(face); // left over
        give(anchor);
        return;
      }
      const rest = open.face % HUNDRED;
      if (!rest) {
        const shut = open;
        closed.push(shut.items); open = null;
        search(face + shut.face);
        closed.pop(); open = shut;
        return;
      }
      if (face + open.face + most(count, HUNDRED - rest) < best.face) return;
      const last = open.items[open.items.length - 1];
      const next = [];
      for (let j = last + 1; j < small.length; j++) {
        const v = small[j];
        if (taken[j]) continue;
        const holder = open.by.get(v.account.type);
        if (holder && holder !== v.account) continue;
        const twin = small[j - 1];
        if (j - 1 > last && !taken[j - 1] && twin.account === v.account && twin.face === v.face) continue;
        next.push(j);
      }
      next.sort((x, y) => ((rest + small[x].face) % HUNDRED ? 1 : 0) - ((rest + small[y].face) % HUNDRED ? 1 : 0));
      for (const j of next) {
        const v = small[j];
        const had = open.by.has(v.account.type);
        take(j); open.items.push(j); open.by.set(v.account.type, v.account); open.face += v.face;
        search(face);
        give(j); open.items.pop(); open.face -= v.face;
        if (!had) open.by.delete(v.account.type);
      }
    })(0);

    // Checkouts as account → face; vouchers of a hundred or more join where their account pays already, or any checkout with room.
    const exact = best.groups.map(items => {
      const pay = new Map();
      for (const v of items) pay.set(v.account, (pay.get(v.account) || 0) + v.face);
      return pay;
    });
    const room = (pay, account) => [...pay.keys()].every(other => other === account || other.type !== account.type);
    for (const account of accounts) {
      const big = sum(account.wallet.coupons.filter(c => c.face % HUNDRED === 0), c => c.face);
      if (!big) continue;
      const home = exact.find(pay => pay.has(account)) || exact.find(pay => room(pay, account));
      if (home) home.set(account, (home.get(account) || 0) + big);
      else exact.push(new Map([[account, big]]));
    }
    for (let a = 0; a < exact.length; a++) for (let b = exact.length - 1; b > a; b--) {
      if ([...exact[b].keys()].every(account => room(exact[a], account))) {
        for (const [account, face] of exact[b]) exact[a].set(account, (exact[a].get(account) || 0) + face);
        exact.splice(b, 1);
      }
    }

    // What is left, per account, and the cheapest checkouts that would use it: fewest hundreds, then fewest checkouts.
    const used = new Map();
    for (const pay of exact) for (const [account, face] of pay) used.set(account, (used.get(account) || 0) + face);
    const leftover = accounts.map(account => ({ account, face: account.wallet.face - (used.get(account) || 0) })).filter(l => l.face > 0);
    const cost = list => sum(list, g => Math.ceil(g.face * MULTIPLE / HUNDRED));
    let cheapest = null;
    steps = 0;
    const bins = [];
    (function place(i) {
      if (++steps > BUDGET) return;
      if (cheapest && (cost(bins) > cheapest.cost || (cost(bins) === cheapest.cost && bins.length >= cheapest.bins.length))) return;
      if (i === leftover.length) {
        cheapest = { cost: cost(bins), bins: bins.map(b => ({ items: [...b.items], face: b.face })) };
        return;
      }
      const l = leftover[i];
      for (const bin of bins) {
        if (bin.items.some(other => other.account.type === l.account.type)) continue;
        bin.items.push(l); bin.face += l.face;
        place(i + 1);
        bin.items.pop(); bin.face -= l.face;
      }
      bins.push({ items: [l], face: l.face });
      place(i + 1);
      bins.pop();
    })(0);

    // Pay in order, letting the payment app pick its vouchers as it does (largest first), and read off what each payment uses.
    const remaining = new Map(accounts.map(account => [account, [...account.wallet.coupons]]));
    const checkout = (entries, extra) => {
      const total = sum(entries, ([, face]) => face * MULTIPLE) + extra;
      const top = entries.reduce((at, entry, i) => (entry[1] > entries[at][1] ? i : at), 0);
      const list = entries.map(([account, face], i) => {
        const spend = face * MULTIPLE + (i === top ? extra : 0);
        const coupons = applied(remaining.get(account), spend);
        remaining.set(account, remaining.get(account).filter(c => !coupons.includes(c)));
        const off = sum(coupons, c => c.face);
        return { member: account.wallet.member, payment: account.wallet.payment, spend, face: off, faces: coupons.map(c => c.face), off, pay: spend - off, ids: coupons.map(c => c.id), order: account.index };
      }).sort((x, y) => x.order - y.order).map(({ order, ...payment }) => payment);
      const face = sum(list, p => p.face);
      return { spend: total, face, pay: total - face, payments: list };
    };
    const checkouts = exact.map(pay => checkout([...pay], 0));
    const left = accounts.filter(account => remaining.get(account).length).map(account => ({ member: account.wallet.member, payment: account.wallet.payment, faces: remaining.get(account).map(c => c.face) }));
    const later = (cheapest ? cheapest.bins : []).map(bin => checkout(bin.items.map(l => [l.account, l.face]), Math.ceil(bin.face * MULTIPLE / HUNDRED) * HUNDRED - bin.face * MULTIPLE));
    const leftFace = sum(leftover, l => l.face);
    const leftSpend = sum(later, c => c.spend);
    return {
      checkouts, // each uses its vouchers exactly
      face: sum(checkouts, c => c.face), spend: sum(checkouts, c => c.spend), pay: sum(checkouts, c => c.pay),
      left: {
        coupons: left, // per wallet, the vouchers no exact checkout uses
        face: leftFace, spend: leftSpend, pay: leftSpend - leftFace,
        extra: leftSpend - leftFace * MULTIPLE, // paid beyond what those vouchers need
        checkouts: later // the cheapest way to use them anyway
      }
    };
  }

  const api = { MEMBERS, WALLETS, FACES, MULTIPLE, MERCHANT, START, END, macauDate, week, weeks, estimate, payments, tally, luck, applied, wallets, plan, hundreds };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Core = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);

// UI and storage. All rules and maths live in core.js.
(() => {
  'use strict';
  const { MEMBERS, WALLETS, FACES } = Core;

  const FIREBASE = {
    apiKey: 'AIzaSyCJY3vzA7xuC-bC6PLGk5wGAe_rjPMP4w4',
    authDomain: 'testing-a7aba.firebaseapp.com',
    databaseURL: 'https://testing-a7aba-default-rtdb.firebaseio.com/',
    projectId: 'testing-a7aba',
    appId: '1:94291975544:web:1fc1e0aff39d8fd0357c8d'
  };
  // Database layout (unchanged from earlier versions):
  //   campaigns/2026R2/weeks/<week key>/coupons/<id> = { member, payment, type, amount, used, usedAt, createdAt, redemption }
  //   campaigns/2026R2/settings/wallets/<member>/<wallet> = true | false
  const ROOT = 'campaigns/2026R2';
  const DEFAULT_WALLETS = {
    爸爸: ['MPay'],
    媽媽: ['MPay', '中銀', '工銀', '大豐', '國際'],
    姐姐: ['MPay', '中銀', '工銀', '大豐', '支付寶', 'UEPay'],
    昌哥: ['MPay', '中銀', '工銀', '支付寶', 'UEPay'],
    妹妹: ['MPay', '中銀', '工銀', '國際', '支付寶', 'UEPay']
  };
  const CACHE = 'coupons-v5';
  const PLAN = 'coupons-plan'; // the price being planned, kept while the family leaves to pay in another app
  const PLAN_HOURS = 2;

  const $ = id => document.getElementById(id);
  const esc = value => String(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
  const num = value => new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(value);
  const mop = value => `MOP ${num(value)}`;
  const sum = (list, pick) => list.reduce((total, item) => total + pick(item), 0);

  const state = {
    week: Core.week(Core.macauDate()), // null outside the campaign
    weeks: {}, // every week's records, week key → id → row
    coupons: {}, // this week's records, id → row
    wallets: defaultWallets(), // member → wallet → enabled
    online: false,
    price: null, // the purchase being planned, or null
    merchantOk: false, // the shop being planned for accepts merchant coupons
    round: false, // the shop only sells cash vouchers: plan whole checkouts in hundreds instead of a price
    skip: new Set() // family members whose coupons are hidden and left out of the plan; remembered on this phone
  };
  let db = null;
  let sheetAction = null;
  let sheetChange = null; // called when something in the open sheet is ticked or unticked
  let sheetBack = null; // where the cancel button of a sheet opened from another sheet leads
  let sheetStay = false; // saving leaves the sheet open
  let toastTimer = null;

  // ---------- data ----------

  function defaultWallets() {
    return Object.fromEntries(MEMBERS.map(member => [member, Object.fromEntries(WALLETS.map(wallet => [wallet, DEFAULT_WALLETS[member].includes(wallet)]))]));
  }

  function cleanWallets(value) {
    const safe = defaultWallets();
    for (const member of MEMBERS) for (const wallet of WALLETS) {
      if (typeof value?.[member]?.[wallet] === 'boolean') safe[member][wallet] = value[member][wallet];
    }
    return safe;
  }

  function cleanCoupons(value) {
    const safe = {};
    for (const [id, row] of Object.entries(value || {})) {
      if (!row || !MEMBERS.includes(row.member) || !WALLETS.includes(row.payment)) continue;
      const gov = row.type === 'gov' && FACES.includes(Number(row.amount));
      const type = gov ? 'gov' : ['merchant', 'gift'].includes(row.type) ? row.type : 'zero';
      safe[id] = { ...row, type, amount: gov ? Number(row.amount) : 0, used: row.used === true };
    }
    return safe;
  }

  const activeWallets = member => WALLETS.filter(wallet => state.wallets[member][wallet]);
  // A week's stored map as a list, oldest draw first, each row carrying its id.
  const records = coupons => Object.entries(coupons || {})
    .sort(([a, x], [b, y]) => (x.createdAt || 0) - (y.createdAt || 0) || a.localeCompare(b))
    .map(([id, c]) => ({ id, ...c }));
  const draws = (member, payment) => records(state.coupons).filter(c => c.member === member && c.payment === payment);

  // Every list is the same table: a label, then the numbers.
  const head = (...labels) => `<div class="cols" aria-hidden="true"><span></span>${labels.map(label => `<span>${label}</span>`).join('')}</div>`;
  const cells = (...values) => `<span>${values.map(num).join('</span><span>')}</span>`;
  const HISTORY = ['抽中', '給商家', '自付']; // every list's numbers: e-voucher value, what the shop is paid, what comes out of pocket after the coupons
  const whole = (...values) => cells(...values.map(Math.round)); // three numbers share a row there, so no cents
  const readout = lines => `<dl class="readout">${lines.map(([label, value, big]) => `<div${big ? ' class="big"' : ''}><dt>${label}</dt><dd>${value}</dd></div>`).join('')}</dl>`;
  // One card per family member (`data-m` picks the member's colour): the name with the column names beside it,
  // so the numbers stay labelled however far the page is scrolled; then the member's rows, and a subtotal line when there are several.
  const byMember = (items, row, subtotal, labels = []) => MEMBERS.map(member => {
    const mine = items.filter(item => item.member === member);
    if (!mine.length) return '';
    return `<section class="person" data-m="${MEMBERS.indexOf(member)}"><h3><span>${esc(member)}</span>${labels.map(label => `<span>${label}</span>`).join('')}</h3>${mine.map(row).join('')}${subtotal && mine.length > 1 ? `<div class="row sub"><span>小計</span>${subtotal(mine)}</div>` : ''}</section>`;
  }).join('');
  // Coupons as tags, so they never look like the amounts beside them. Each is [text, extra class].
  const tags = list => `<span class="tags">${list.map(([text, kind = '']) => `<b class="${kind}">${text}</b>`).join('')}</span>`;
  const whoTag = member => `<b class="who" data-m="${MEMBERS.indexOf(member)}">${esc(member)}</b>`; // a family member's name in their colour
  const faceTags = (faces, merchant) => tags([...faces.map(face => [face]), ...(merchant ? [['商戶', 'other']] : [])]);
  const drawTags = list => tags(list.map(c => [({ gov: c.amount, merchant: '商戶', gift: '禮遇' })[c.type] || '—',
    `${c.type === 'gov' ? '' : c.type === 'zero' ? 'none' : 'other'}${c.used ? ' used' : ''}`]));

  function saveCache() {
    try { localStorage.setItem(CACHE, JSON.stringify({ weeks: state.weeks, wallets: state.wallets, skip: [...state.skip] })); } catch { /* storage full or blocked */ }
  }

  // `byWeek` is week key → stored coupon map.
  function setWeeks(byWeek) {
    state.weeks = Object.fromEntries(Object.entries(byWeek || {}).map(([key, coupons]) => [key, cleanCoupons(coupons)]));
    state.coupons = (state.week && state.weeks[state.week.key]) || {};
  }

  // Phones often reload the page after a trip to the payment app, so the price typed in is kept on this phone
  // for a while, for this week only, and dropped once it is cleared or recorded as paid.
  function savePlan() {
    try {
      if ((state.price || state.round) && state.week) localStorage.setItem(PLAN, JSON.stringify({ price: state.price, merchantOk: state.merchantOk, round: state.round, week: state.week.key, at: Date.now() }));
      else localStorage.removeItem(PLAN);
    } catch { /* storage full or blocked */ }
  }

  function loadPlan() {
    try {
      const saved = JSON.parse(localStorage.getItem(PLAN) || 'null');
      if (!saved || saved.week !== state.week?.key || !(Date.now() - saved.at < PLAN_HOURS * 3600000) || !(saved.price > 0 || saved.round === true)) { savePlan(); return; }
      state.price = saved.price > 0 ? saved.price : null;
      state.merchantOk = saved.merchantOk === true;
      state.round = saved.round === true;
      $('price').value = state.price ? String(state.price) : '';
      $('merchantOk').checked = state.merchantOk;
      $('roundOk').checked = state.round;
    } catch { /* ignore a broken entry */ }
  }

  function loadCache() {
    try {
      const cached = JSON.parse(localStorage.getItem(CACHE) || '{}');
      state.wallets = cleanWallets(cached.wallets);
      setWeeks(cached.weeks);
      state.skip = new Set((cached.skip || []).filter(member => MEMBERS.includes(member)));
    } catch { /* ignore a broken cache */ }
  }

  function connect() {
    if (typeof firebase === 'undefined') return;
    if (!firebase.apps.length) firebase.initializeApp(FIREBASE);
    db = firebase.database();
    db.ref('.info/connected').on('value', snapshot => { state.online = snapshot.val() === true; render(); });
    db.ref(`${ROOT}/settings/wallets`).on('value', snapshot => { state.wallets = cleanWallets(snapshot.val()); saveCache(); render(); });
    db.ref(`${ROOT}/weeks`).on('value', snapshot => {
      setWeeks(Object.fromEntries(Object.entries(snapshot.val() || {}).map(([key, week]) => [key, week?.coupons])));
      saveCache();
      render();
    });
  }

  // A new day can end the week (Friday) or change how soon the vouchers expire.
  function checkDate() {
    const next = Core.week(Core.macauDate());
    if (next?.key === state.week?.key && next?.daysLeft === state.week?.daysLeft) return;
    const changed = next?.key !== state.week?.key;
    state.week = next;
    if (changed) { state.coupons = (next && state.weeks[next.key]) || {}; state.price = null; $('price').value = ''; savePlan(); }
    render();
  }

  // `updates` are paths under this week, e.g. { 'coupons/<id>/used': true }.
  // An earlier week can be named; with no `message` the screen itself shows the result.
  function write(updates, message, undo, weekKey = state.week?.key) {
    if (!db || !weekKey) { toast('未能連線，請稍後再試'); return; }
    if (!state.online) toast('離線中，連線後會自動儲存');
    db.ref(`${ROOT}/weeks/${weekKey}`).update(updates).then(
      () => { if (message) toast(message, undo); },
      () => { if ($('sheet').open) $('sheet').close(); toast('儲存失敗，請再試一次'); } // the toast sits under an open sheet
    );
  }

  // What is stored with the coupons of one payment.
  const redemption = (payment, transactionId, date = Core.macauDate()) => ({
    date, transactionId, amountKind: 'actual', amountSource: 'coupon-face-value',
    actualSpendCents: Math.round(payment.spend * 100), actualPaidCents: Math.round(payment.pay * 100)
  });

  function markUsed(payments) {
    const now = Date.now();
    const updates = {};
    payments.forEach((payment, index) => {
      const stored = redemption(payment, `${now}-${index}`);
      for (const id of payment.ids) {
        updates[`coupons/${id}/used`] = true;
        updates[`coupons/${id}/usedAt`] = now;
        updates[`coupons/${id}/redemption`] = stored;
      }
    });
    const ids = payments.flatMap(payment => payment.ids);
    write(updates, `已記為已用：券 ${mop(sum(payments, p => p.off))}`, () => markUnused(ids));
  }

  function markUnused(ids) {
    const updates = {};
    for (const id of ids) {
      updates[`coupons/${id}/used`] = false;
      updates[`coupons/${id}/usedAt`] = null;
      updates[`coupons/${id}/redemption`] = null;
    }
    write(updates, '已復原');
  }

  function saveDraws(member, payment, values) {
    const now = Date.now();
    const updates = {};
    for (const old of draws(member, payment)) updates[`coupons/${old.id}`] = null;
    values.forEach((value, index) => {
      const gov = FACES.includes(Number(value));
      updates[`coupons/c${now}${index}${Math.random().toString(36).slice(2, 8)}`] = {
        member, payment, type: gov ? 'gov' : value, amount: gov ? Number(value) : value === 'merchant' ? Core.MERCHANT.off : 0, used: false, createdAt: now + index
      };
    });
    write(updates, `已儲存：${member} · ${payment}`);
  }

  // ---------- 用券 ----------

  function renderUse() {
    const week = state.week;
    const list = Core.wallets(state.coupons);
    const total = sum(list, w => w.face);
    const urgent = Boolean(week) && week.daysLeft <= 1 && total > 0;
    $('caption').textContent = !week ? '活動已結束'
      : `本週未用電子券 · ${week.daysLeft === 0 ? '今晚到期' : week.daysLeft === 1 ? '明晚到期' : '週四到期'}`;
    $('caption').classList.toggle('urgent', urgent);
    $('hero').textContent = week ? mop(total) : '';
    $('hero').classList.toggle('urgent', urgent);
    const round = Boolean(week) && state.round && total > 0;
    document.querySelector('.price').hidden = round || !week || (!total && !Core.wallets(state.coupons, { merchant: true }).length);
    $('clearPrice').hidden = !$('price').value;
    $('roundBox').hidden = !week || !total;

    const withMerchant = Core.wallets(state.coupons, { merchant: true });
    const hasMerchant = withMerchant.some(w => w.merchantId);
    const price = !round && (total || hasMerchant) ? state.price : null;
    $('merchantBox').hidden = !price || !hasMerchant;
    const owners = MEMBERS.filter(member => (price && state.merchantOk ? withMerchant : list).some(w => w.member === member));
    $('who').hidden = owners.length < 2;
    $('who').innerHTML = owners.map(member =>
      `<label data-m="${MEMBERS.indexOf(member)}"><input type="checkbox" data-member="${esc(member)}"${state.skip.has(member) ? '' : ' checked'}><span>${esc(member)}</span></label>`).join('');
    const result = price ? currentPlan() : null;
    $('verdict').hidden = !result;
    $('markPlan').hidden = !result?.payments.length;
    const columns = head(...HISTORY);
    const subtotal = mine => cells(sum(mine, item => item.face), sum(mine, item => item.spend), sum(mine, item => item.pay));

    if (round) {
      const hundred = currentHundreds();
      const all = [...hundred.checkouts, ...hundred.left.checkouts];
      const left = hundred.left;
      $('verdict').hidden = false;
      $('verdict').innerHTML = !all.length ? '沒有可用的券' : !hundred.checkouts.length ? '沒有剛好整百的結帳'
        : `分 ${hundred.checkouts.length} 次結帳，${left.face ? `剛好用 ${mop(hundred.face)}，還剩 ${mop(left.face)}` : '券全部剛好用完'}`;
      $('verdict').classList.toggle('good', Boolean(hundred.checkouts.length) && !left.face);
      const card = (checkout, index) => `<section class="person checkout"><h3><span>第 ${index + 1} 次</span>${HISTORY.map(label => `<span>${label}</span>`).join('')}</h3>`
        + checkout.payments.map(p => `<div class="row"><span>${whoTag(p.member)}${esc(p.payment)}${faceTags(p.faces)}</span>${cells(p.face, p.spend, p.pay)}</div>`).join('')
        + `<div class="row sub"><span>結帳</span>${cells(checkout.face, checkout.spend, checkout.pay)}</div>`
        + (index === 0 ? `<button class="primary" type="button" data-paid>第 1 次已付款，記為已用</button>` : '') + '</section>';
      $('useList').innerHTML = !all.length ? '' : columns
        + (hundred.checkouts.length ? `<div class="row total"><span>合計</span>${cells(hundred.face, hundred.spend, hundred.pay)}</div>` : '')
        + hundred.checkouts.map(card).join('')
        + (left.face ? `<p class="aside">剩下的券用完要再付 ${mop(left.spend)}<small>比剛好多付 ${mop(left.extra)}</small></p>` : '')
        + left.checkouts.map((checkout, index) => card(checkout, hundred.checkouts.length + index)).join('');
    } else if (result) {
      const left = total - result.face; // of the whole family's e-vouchers
      const hint = result.exact ? '剛剛好' : result.next ? `再買 ${mop(result.next.more)}，多減 ${mop(result.next.gain)}` : '';
      $('verdict').innerHTML = !result.least ? '沒有可用的券'
        : !result.off ? `未滿 ${mop(result.least)}，用不到券`
          : `券減 ${mop(result.off)}，電子券${left ? `還剩 ${mop(left)}` : '全部用完'}${hint ? `<small>${hint}</small>` : ''}`;
      $('verdict').classList.toggle('good', Boolean(result.off) && !left);
      $('useList').innerHTML = !result.payments.length ? '' : columns
        + `<div class="row total"><span>合計</span>${cells(result.face, price, result.pay)}</div>`
        + byMember(result.payments, p => `<div class="row"><span>${esc(p.payment)}${faceTags(p.faces, p.merchant)}</span>${cells(p.face, p.spend, p.pay)}</div>`, subtotal, HISTORY);
    } else if (!total) {
      const nothingYet = week && !Object.keys(state.coupons).length;
      $('useList').innerHTML = nothingYet ? '<a class="primary" href="#register">登記抽獎結果</a>' : '';
    } else {
      const shown = list.filter(w => !state.skip.has(w.member));
      $('useList').innerHTML = !shown.length ? '' : columns
        + `<div class="row total"><span>${shown.length === list.length ? '全家' : '合計'}</span>${subtotal(shown)}</div>`
        + byMember(shown, w => `<button class="row" type="button" data-use="${esc(w.member)}|${esc(w.payment)}" aria-label="${esc(w.member)} ${esc(w.payment)}：券 ${w.coupons.map(c => c.face).join('、')}，給商家 ${mop(w.spend)}，自付 ${mop(w.pay)}"><span>${esc(w.payment)}${faceTags(w.coupons.map(c => c.face))}</span>${cells(w.face, w.spend, w.pay)}</button>`, subtotal, HISTORY);
    }

    // Used this week, one row per payment made: what the shop got and what was paid out of pocket.
    const used = Core.payments(records(state.coupons));
    $('usedBox').hidden = !used.length;
    $('usedSummary').textContent = `已用電子券 ${mop(sum(used, p => p.face))}`;
    const paid = mine => whole(sum(mine, p => p.face), sum(mine, p => p.spend), sum(mine, p => p.pay)); // real amounts can have cents; the list shows whole MOP
    $('usedList').innerHTML = columns
      + `<div class="row total"><span>全家</span>${paid(used)}</div>`
      + byMember(used, p => `<button class="row" type="button" data-used="${esc(p.ids.join(','))}" aria-label="${esc(p.member)} ${esc(p.payment)}：給商家 ${mop(p.spend)}，自付 ${mop(p.pay)}"><span>${esc(p.payment)}${faceTags(p.faces, p.merchant)}</span>${paid([p])}</button>`, paid, HISTORY);
  }

  // Checkouts in hundreds for the ticked family members' e-vouchers. The search takes a moment, so the last answer is kept.
  let hundredsMemo = { key: null, result: null };
  function currentHundreds() {
    const list = Core.wallets(state.coupons).filter(w => !state.skip.has(w.member));
    const key = JSON.stringify(list.map(w => [w.member, w.payment, w.coupons]));
    if (hundredsMemo.key !== key) hundredsMemo = { key, result: Core.hundreds(list) };
    return hundredsMemo.result;
  }

  // The best way to pay the price typed in, using only the ticked family members' coupons.
  function currentPlan() {
    const list = Core.wallets(state.coupons, { merchant: state.merchantOk }).filter(w => !state.skip.has(w.member));
    return Core.plan(list, state.price);
  }

  // A payment already made: what was paid, and the way to take it back.
  function openUsedSheet(ids) {
    const payment = Core.payments(records(state.coupons)).find(p => p.ids.join(',') === ids);
    if (!payment) return;
    openSheet({
      title: `${payment.member} · ${payment.payment}`,
      body: readout([['給商家', mop(payment.spend)], ['券減', mop(payment.off)], ['自付', mop(payment.pay), true]]),
      ok: '復原為未用',
      action: () => markUnused(payment.ids)
    });
  }

  // Pay with one wallet. With several coupons, tick the ones used this time; all are ticked to start with.
  function openUseSheet(member, payment) {
    const wallet = Core.wallets(state.coupons).find(w => w.member === member && w.payment === payment);
    if (!wallet) return;
    const boxes = () => [...$('sheetBody').querySelectorAll('input')];
    const picked = () => {
      const coupons = boxes().length ? wallet.coupons.filter((_, index) => boxes()[index].checked) : wallet.coupons;
      const face = sum(coupons, c => c.face);
      return { member, payment, off: face, spend: face * Core.MULTIPLE, pay: face * (Core.MULTIPLE - 1), ids: coupons.map(c => c.id) };
    };
    const figures = p => readout([['給商家', mop(p.spend)], ['券減', mop(p.off)], ['自付', mop(p.pay), true]]);
    openSheet({
      title: `${member} · ${payment}`,
      body: (wallet.coupons.length < 2 ? '' : `<fieldset class="chips" aria-label="這次用哪幾張券">${wallet.coupons.map(c =>
        `<label><input type="checkbox" checked><span>${c.face}</span></label>`).join('')}</fieldset>`)
        + `<div id="figures">${figures({ ...wallet, off: wallet.face })}</div>`,
      ok: '已付款，記為已用',
      change: () => {
        const now = picked();
        boxes()[0].setCustomValidity(now.ids.length ? '' : 'pick one'); // nothing ticked: nothing to save
        $('figures').innerHTML = figures(now);
      },
      action: () => markUsed([picked()])
    });
  }

  // ---------- 登記 ----------

  function renderRegister() {
    const all = MEMBERS.flatMap(member => activeWallets(member).map(payment => ({ member, payment, draws: draws(member, payment) })));
    const pending = all.filter(w => !w.draws.length).length;
    $('regCaption').textContent = state.week ? `已登記 ${all.length - pending} / ${all.length}` : '活動已結束';
    // Draws happen Friday to Sunday, so the reminder badge only shows on those days.
    const drawing = Boolean(state.week) && state.week.daysLeft >= 4;
    $('badge').hidden = !drawing || !pending;
    $('badge').textContent = pending;
    $('regList').innerHTML = !state.week ? '' : byMember(all, w =>
      `<button class="row two" type="button" data-reg="${esc(w.member)}|${esc(w.payment)}"><span>${esc(w.payment)}</span>${w.draws.length ? drawTags(w.draws) : '<span class="todo">未登記</span>'}</button>`);

    // Every week so far: e-voucher value drawn and used.
    const weeks = Core.weeks(Core.macauDate());
    const tallies = weeks.map(week => Core.tally(records(state.weeks[week.key])));
    const weekRow = (key, label, won, spend, pay, total) => `<button class="row${total ? ' total' : ''}" type="button" data-week="${key}" aria-label="${label.replace(/<.*/, '')}：抽中 ${mop(won)}，給商家 ${mop(spend)}，自付 ${mop(pay)}"><span>${label}</span>${whole(won, spend, pay)}</button>`;
    $('weeksBox').hidden = !weeks.length;
    $('weekList').innerHTML = head(...HISTORY)
      + weekRow('all', '全期', sum(tallies, t => t.won), sum(tallies, t => t.spend), sum(tallies, t => t.pay), true)
      + weeks.map((week, index) => weekRow(week.key, `${weekName(week)}<small>${weekDates(week)}</small>`, tallies[index].won, tallies[index].spend, tallies[index].pay)).join('');

    $('walletSettings').innerHTML = MEMBERS.map(member => `<fieldset class="chips"><legend>${esc(member)}</legend>${WALLETS.map(wallet =>
      `<label><input type="checkbox" data-wallet="${esc(member)}|${esc(wallet)}"${state.wallets[member][wallet] ? ' checked' : ''}><span>${esc(wallet)}</span></label>`).join('')}</fieldset>`).join('');
  }

  const weekName = week => (week.key === state.week?.key ? '本週' : `第 ${week.number} 週`);
  const weekDates = week => [week.start, week.end].map(day => `${Number(day.slice(5, 7))}/${Number(day.slice(8))}`).join(' – ');

  // One week, or the whole campaign (`key` "all"), read only: totals, who was luckiest, and every wallet's draws.
  function openWeekSheet(key) {
    const weeks = Core.weeks(Core.macauDate());
    const week = weeks.find(w => w.key === key);
    const sets = (week ? [week] : weeks).map(w => records(state.weeks[w.key]));
    const all = sets.flat();
    // Totals of the rows that pass `keep`, added up week by week because a payment belongs to one week.
    const total = (field, keep = () => true) => sum(sets, set => Core.tally(set.filter(keep))[field]);
    const figures = keep => whole(total('won', keep), total('spend', keep), total('pay', keep));
    const luck = Core.luck(all);
    const top = entry => `${esc(entry.name)} · ${mop(entry.won)}`;
    const wallets = MEMBERS.flatMap(member => WALLETS.map(payment => ({ member, payment, draws: all.filter(c => c.member === member && c.payment === payment) }))).filter(w => w.draws.length);
    openSheet({
      title: week ? `${weekName(week)} · ${weekDates(week)}` : '全期',
      body: !all.length ? '<p class="note">沒有登記</p>' : readout([
        ['抽中', mop(total('won'))], ['已用', mop(total('used'))], ['給商家', mop(total('spend'))], ['自付', mop(total('pay'))],
        ...(luck.member ? [['手氣王', top(luck.member)]] : []), ...(luck.wallet ? [['最旺錢包', top(luck.wallet)]] : []),
        ...(luck.merchant ? [['商戶券', `${luck.merchant} 張`]] : []), ...(luck.gift ? [['禮遇券', `${luck.gift} 張`]] : [])
      ]) + byMember(wallets, w => {
        const inside = `<span>${esc(w.payment)}${week ? drawTags(w.draws) : ''}</span>${figures(c => c.member === w.member && c.payment === w.payment)}`;
        // In one week, a wallet with coupons opens so that a forgotten payment can be recorded.
        return week && w.draws.some(usable)
          ? `<button class="row" type="button" data-past="${key}|${esc(w.member)}|${esc(w.payment)}">${inside}</button>` : `<div class="row">${inside}</div>`;
      }, mine => figures(c => c.member === mine[0].member), HISTORY),
      ok: ''
    });
  }

  const usable = c => c.type === 'gov' || c.type === 'merchant';

  // A wallet in one week: tick the coupons that were really used. For payments nobody recorded at the time, and for taking one back.
  // Saving returns to the week, which shows the result.
  function openPastSheet(key, member, payment) {
    const week = Core.weeks(Core.macauDate()).find(w => w.key === key);
    const coupons = records(state.weeks[key]).filter(c => c.member === member && c.payment === payment && usable(c));
    const boxes = () => [...$('sheetBody').querySelectorAll('input')];
    const added = () => coupons.filter((c, index) => boxes()[index].checked && !c.used);
    const dropped = () => coupons.filter((c, index) => !boxes()[index].checked && c.used);
    const guess = list => Core.estimate(list.filter(c => c.type === 'gov').map(c => c.amount), list.some(c => c.type === 'merchant'));
    const back = () => openWeekSheet(key);
    const change = () => {
      const now = guess(added());
      boxes()[0].setCustomValidity(added().length || dropped().length ? '' : 'nothing changed');
      $('figures').innerHTML = readout([['給商家', mop(now.spend)], ['券減', mop(now.off)], ['自付', mop(now.pay), true]]);
    };
    openSheet({
      title: `${weekName(week)} · ${member} · ${payment}`,
      body: `<fieldset class="chips" aria-label="用過哪幾張券">${coupons.map(c =>
        `<label><input type="checkbox"${c.used ? ' checked' : ''}><span>${c.type === 'gov' ? c.amount : '商戶'}</span></label>`).join('')}</fieldset><div id="figures"></div>`,
      ok: '儲存', back, stay: true, change,
      action: () => {
        const now = Date.now();
        const today = Core.macauDate();
        const stored = redemption(guess(added()), `${now}-0`, today < week.end ? today : week.end);
        const updates = {};
        for (const c of added()) Object.assign(updates, { [`coupons/${c.id}/used`]: true, [`coupons/${c.id}/usedAt`]: now, [`coupons/${c.id}/redemption`]: stored });
        for (const c of dropped()) Object.assign(updates, { [`coupons/${c.id}/used`]: false, [`coupons/${c.id}/usedAt`]: null, [`coupons/${c.id}/redemption`]: null });
        write(updates, '', null, key);
        back();
      }
    });
    change();
    updateSheetOk();
  }

  // Everything as one file, in the same shape as the database.
  function exportBackup() {
    const data = {
      campaign: '2026R2', exportedAt: new Date().toISOString(),
      weeks: Object.fromEntries(Object.entries(state.weeks).map(([key, coupons]) => [key, { coupons }])),
      settings: { wallets: state.wallets }
    };
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    link.download = `消費券備份-${Core.macauDate()}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    toast('已匯出備份');
  }

  function openRegisterSheet(member, payment) {
    const existing = draws(member, payment);
    const locked = existing.some(c => c.used);
    const current = index => (!existing[index] ? '' : existing[index].type === 'gov' ? String(existing[index].amount) : existing[index].type);
    const options = [...FACES.map(face => [String(face), face]), ['merchant', '商戶券'], ['gift', '禮遇券'], ['zero', '沒有']];
    openSheet({
      title: `${member} · ${payment}`,
      body: [0, 1, 2].map(index => `<fieldset class="chips"${locked ? ' disabled' : ''}><legend>第 ${index + 1} 次</legend>${options.map(([value, label]) =>
        `<label><input type="radio" name="draw${index}" value="${value}"${current(index) === value ? ' checked' : ''} required><span>${label}</span></label>`).join('')}</fieldset>`).join('')
        + (locked ? '<p class="note">已用過券。要改請先在「用券」頁復原。</p>' : ''),
      ok: locked ? '' : '儲存',
      action: form => saveDraws(member, payment, [0, 1, 2].map(index => form.elements[`draw${index}`].value))
    });
  }

  // ---------- sheet, toast, navigation ----------

  // `back` turns the cancel button into a way back to the sheet before; `stay` keeps the sheet open when saving.
  function openSheet({ title, body, ok, action, change, back, stay }) {
    $('sheetTitle').textContent = title;
    $('sheetBody').innerHTML = body;
    $('sheetOk').textContent = ok;
    $('sheetOk').hidden = !ok;
    $('sheetCancel').textContent = back ? '返回' : ok ? '取消' : '關閉';
    sheetAction = action;
    sheetChange = change;
    sheetBack = back;
    sheetStay = stay;
    updateSheetOk();
    if (!$('sheet').open) {
      $('sheet').showModal();
      history.pushState({ sheet: true }, ''); // so the phone's back button closes the sheet
    }
    $('sheet').scrollTop = 0; // a long sheet opens at its top, not at the focused button
  }

  function updateSheetOk() {
    $('sheetOk').disabled = !$('sheetForm').checkValidity();
  }

  function toast(message, undo) {
    clearTimeout(toastTimer);
    $('toast').innerHTML = `<span>${esc(message)}</span>${undo ? '<button type="button" class="link">復原</button>' : ''}`;
    $('toast').hidden = false;
    $('toast').querySelector('button')?.addEventListener('click', () => { $('toast').hidden = true; undo(); });
    toastTimer = setTimeout(() => { $('toast').hidden = true; }, undo ? 8000 : 3500);
  }

  function render() {
    const tab = location.hash === '#register' ? 'register' : 'use';
    $('use').hidden = tab !== 'use';
    $('register').hidden = tab !== 'register';
    for (const link of document.querySelectorAll('.tabs a')) {
      if (link.dataset.tab === tab) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    renderUse();
    renderRegister();
  }

  $('price').addEventListener('input', () => {
    const value = Number($('price').value.replace(/[^\d.]/g, ''));
    state.price = value > 0 ? Math.round(value * 100) / 100 : null;
    savePlan();
    renderUse();
  });
  $('merchantOk').addEventListener('change', () => { state.merchantOk = $('merchantOk').checked; savePlan(); renderUse(); });
  $('roundOk').addEventListener('change', () => { state.round = $('roundOk').checked; savePlan(); renderUse(); });
  $('who').addEventListener('change', event => {
    const member = event.target.dataset.member;
    if (event.target.checked) state.skip.delete(member); else state.skip.add(member);
    saveCache();
    renderUse();
  });
  $('clearPrice').addEventListener('click', () => {
    $('price').value = '';
    state.price = null;
    savePlan();
    renderUse();
    $('price').focus();
  });
  $('markPlan').addEventListener('click', () => {
    const result = currentPlan();
    $('price').value = '';
    state.price = null;
    savePlan();
    markUsed(result.payments);
  });
  $('useList').addEventListener('click', event => {
    if (event.target.closest('[data-paid]')) {
      const hundred = currentHundreds();
      const first = [...hundred.checkouts, ...hundred.left.checkouts][0];
      if (first) markUsed(first.payments.filter(p => p.ids.length));
      return;
    }
    const row = event.target.closest('[data-use]');
    if (row) openUseSheet(...row.dataset.use.split('|'));
  });
  $('usedList').addEventListener('click', event => {
    const row = event.target.closest('[data-used]');
    if (row) openUsedSheet(row.dataset.used);
  });
  $('export').addEventListener('click', exportBackup);
  $('regList').addEventListener('click', event => {
    const row = event.target.closest('[data-reg]');
    if (row) openRegisterSheet(...row.dataset.reg.split('|'));
  });
  $('weekList').addEventListener('click', event => {
    const row = event.target.closest('[data-week]');
    if (row) openWeekSheet(row.dataset.week);
  });
  $('walletSettings').addEventListener('change', event => {
    const [member, wallet] = event.target.dataset.wallet.split('|');
    state.wallets[member][wallet] = event.target.checked;
    render();
    if (!db) { toast('未能連線，請稍後再試'); return; }
    db.ref(`${ROOT}/settings/wallets/${member}/${wallet}`).set(event.target.checked).catch(() => toast('儲存失敗，請再試一次'));
  });

  $('sheetForm').addEventListener('change', () => { if (sheetChange) sheetChange(); updateSheetOk(); });
  $('sheetForm').addEventListener('submit', event => {
    event.preventDefault();
    const action = sheetAction;
    if (!sheetStay) $('sheet').close();
    if (action) action($('sheetForm'));
  });
  $('sheetCancel').addEventListener('click', () => { if (sheetBack) sheetBack(); else $('sheet').close(); });
  $('sheetBody').addEventListener('click', event => {
    const row = event.target.closest('[data-past]');
    if (row) openPastSheet(...row.dataset.past.split('|'));
  });
  $('sheet').addEventListener('click', event => { if (event.target === $('sheet')) $('sheet').close(); });
  $('sheet').addEventListener('close', () => {
    sheetAction = sheetChange = sheetBack = null;
    sheetStay = false;
    if (history.state?.sheet) history.back();
  });
  window.addEventListener('popstate', () => {
    if ($('sheet').open) $('sheet').close();
    render();
  });
  window.addEventListener('hashchange', () => { window.scrollTo(0, 0); render(); });
  document.addEventListener('visibilitychange', checkDate);
  setInterval(checkDate, 60000);

  // Opening the site always starts on 用券, whatever page was showing last time; this also clears a sheet left open by a reload.
  if (history.state?.sheet || location.hash) history.replaceState(null, '', location.pathname + location.search);
  loadCache();
  loadPlan();
  render();
  connect();
})();

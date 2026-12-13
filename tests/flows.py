"""Walks every user flow in a real browser against tests/mock-firebase.js.  Run: python3 tests/flows.py"""
import functools, http.server, json, re, threading
from datetime import datetime, timezone
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args): pass
server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Quiet, directory=str(ROOT)))
threading.Thread(target=server.serve_forever, daemon=True).start()
URL = f'http://127.0.0.1:{server.server_port}/'

def coupon(member, payment, kind, amount=0, used=False, **extra):
    return {'member': member, 'payment': payment, 'type': kind, 'amount': amount, 'used': used, 'createdAt': 1, **extra}

SEED = {'campaigns': {'2026R2': {'weeks': {'2026R2-W1': {'coupons': {
    'a1': coupon('爸爸', 'MPay', 'gov', 20), 'a2': coupon('爸爸', 'MPay', 'zero'), 'a3': coupon('爸爸', 'MPay', 'zero'),
    'b1': coupon('媽媽', '工銀', 'gov', 50), 'b2': coupon('媽媽', '工銀', 'gov', 10), 'b3': coupon('媽媽', '工銀', 'zero'),
    'd1': coupon('媽媽', '大豐', 'gov', 20), 'd2': coupon('媽媽', '大豐', 'merchant', 12), 'd3': coupon('媽媽', '大豐', 'zero'),
    'e1': coupon('姐姐', '中銀', 'gov', 100), 'e2': coupon('姐姐', '中銀', 'gov', 10), 'e3': coupon('姐姐', '中銀', 'gift'),
    'u1': coupon('昌哥', 'MPay', 'gov', 50, True, usedAt=5, redemption={'transactionId': 't1'}),
    'u2': coupon('昌哥', 'MPay', 'zero'), 'u3': coupon('昌哥', 'MPay', 'zero'),
}}}}}}

OUTSIDE = re.compile(r'^https?://(?!127\.0\.0\.1[:/])')  # everything but this test server: the real Firebase must never load

def open_page(browser, now, width=375):
    page = browser.new_page(viewport={'width': width, 'height': 780}, timezone_id='America/New_York')  # phone zone must not matter
    page.clock.install(time=now)
    page.add_init_script(f'window.__seed = {json.dumps(SEED)};')
    page.add_init_script(path=str(ROOT / 'tests' / 'mock-firebase.js'))
    page.route(OUTSIDE, lambda route: route.fulfill(status=200, content_type='application/javascript', body=''))
    page.errors = []
    page.on('pageerror', lambda error: page.errors.append(str(error)))
    page.goto(URL)
    assert page.evaluate('typeof firebase.SDK_VERSION') == 'undefined', 'the real Firebase SDK loaded: stop before touching family data'
    return page

text = lambda page, selector: ' '.join(page.locator(selector).inner_text().split())
writes = lambda page: page.evaluate('window.__db.writes.length')
fits = lambda page: page.evaluate('document.documentElement.scrollWidth <= innerWidth')
# Numbers and names that spill out of their column (and so sit on top of their neighbour), among what is on screen.
spills = lambda page: page.evaluate("[...document.querySelectorAll('.row > span, .cols > span, .person h3 > span')].filter(e => e.offsetParent && e.scrollWidth > e.clientWidth + 1).map(e => e.textContent)")
SAT = datetime(2026, 10, 10, 4, tzinfo=timezone.utc)

with sync_playwright() as p:
    browser = p.chromium.launch(args=['--no-sandbox'])

    # 1. First screen: what is left, per person and wallet.
    page = open_page(browser, SAT)
    assert text(page, '#caption') == '本週未用電子券 · 週四到期'
    assert text(page, '#hero') == 'MOP 210'
    listing = text(page, '#useList')
    for expected in ('抽中 給商家 自付 全家 210 630 420', '爸爸 抽中 給商家 自付 MPay 20 20 60 40', '媽媽 抽中 給商家 自付 工銀 50 10 60 180 120 大豐 20 20 60 40 小計 80 240 160', '姐姐 抽中 給商家 自付 中銀 100 10 110 330 220'):
        assert expected in listing, (expected, listing)
    assert '昌哥' not in listing and '商戶' not in page.locator('#use').inner_text() and '禮遇' not in page.locator('#use').inner_text()
    assert text(page, '#usedSummary') == '已用電子券 MOP 50'
    assert text(page, '#badge') == '18'
    assert text(page, '#who') == '爸爸 媽媽 姐姐' and page.locator('#who input:checked').count() == 3
    assert page.locator('#useList .person').count() == 3 and page.locator('#useList .tags b').count() == 6  # a card per person, a tag per coupon
    assert page.locator('#verdict').is_hidden() and page.locator('#markPlan').is_hidden()
    assert fits(page)
    print('1 first screen PASS')

    # 2. Planning a purchase, and going back by clearing the price.
    page.locator('#price').fill('25')
    assert text(page, '#verdict') == '未滿 MOP 30，用不到券' and page.locator('#markPlan').is_hidden()
    page.locator('#price').fill('700')
    assert text(page, '#verdict') == '券減 MOP 210，電子券全部用完' and '合計 210 700 490' in text(page, '#useList')
    page.locator('#price').fill('400')
    assert text(page, '#verdict') == '券減 MOP 130，電子券還剩 MOP 80 再買 MOP 20，多減 MOP 10'
    assert text(page, '#useList') == '抽中 給商家 自付 合計 130 400 270 爸爸 抽中 給商家 自付 MPay 20 20 60 40 姐姐 抽中 給商家 自付 中銀 100 10 110 340 230'
    assert page.locator('#useList button').count() == 0
    # Merchant coupons join the plan only when the shop takes them.
    assert page.locator('#merchantBox').is_visible() and '商戶' not in text(page, '#useList')
    page.locator('#merchantOk').check()
    assert text(page, '#verdict').startswith('券減 MOP 132，') and '大豐 20 商戶' in text(page, '#useList') and '合計 120 400 268' in text(page, '#useList')
    page.locator('#merchantOk').uncheck()
    assert '合計 130 400 270' in text(page, '#useList')
    page.locator('#price').fill('390')
    assert text(page, '#verdict') == '券減 MOP 130，電子券還剩 MOP 80 剛剛好'
    # Only some of the family's coupons: untick a person and the plan leaves theirs alone.
    page.locator('#price').fill('400')
    assert text(page, '#who') == '爸爸 媽媽 姐姐' and page.locator('#who input:checked').count() == 3
    page.locator('#who [data-member="姐姐"]').uncheck(force=True)
    assert text(page, '#verdict') == '券減 MOP 100，電子券還剩 MOP 110' and '姐姐' not in text(page, '#useList') and '合計 100 400 300' in text(page, '#useList')
    assert '媽媽 抽中 給商家 自付 工銀 50 10 60 280 220 大豐 20 20 60 40 小計 80 340 260' in text(page, '#useList')  # a subtotal for a person paying twice
    page.locator('#who [data-member="媽媽"]').uncheck(force=True)
    assert text(page, '#verdict') == '券減 MOP 20，電子券還剩 MOP 190' and '爸爸 抽中 給商家 自付 MPay 20 20 400 380' in text(page, '#useList')
    page.locator('#who [data-member="爸爸"]').uncheck(force=True)
    assert text(page, '#verdict') == '沒有可用的券' and page.locator('#markPlan').is_hidden()
    for member in ('爸爸', '媽媽'):
        page.locator(f'#who [data-member="{member}"]').check(force=True)
    assert text(page, '#verdict') == '券減 MOP 100，電子券還剩 MOP 110'
    page.locator('#clearPrice').click()
    assert page.locator('#merchantBox').is_hidden() and page.locator('#verdict').is_hidden() and page.locator('#clearPrice').is_hidden()
    # The same choice filters the first screen, and this phone remembers it.
    assert '合計 100 300 200' in text(page, '#useList') and '姐姐' not in text(page, '#useList') and text(page, '#hero') == 'MOP 210'
    page.reload()
    assert page.locator('#who input:checked').count() == 2 and '姐姐' not in text(page, '#useList')
    page.locator('#who [data-member="姐姐"]').check(force=True)
    assert '全家 210 630 420' in text(page, '#useList') and '姐姐 抽中 給商家 自付 中銀 100 10 110 330 220' in text(page, '#useList')
    page.locator('#who [data-member="姐姐"]').uncheck(force=True)
    print('2 plan a purchase PASS')

    # 3. Submit the plan, then undo from the toast.
    page.locator('#price').fill('400')  # 姐姐 is still unticked
    page.locator('#markPlan').click()
    assert text(page, '#hero') == 'MOP 110' and '已記為已用：券 MOP 100' in text(page, '#toast')
    assert page.evaluate("window.__db.root.campaigns['2026R2'].weeks['2026R2-W1'].coupons.e1.used") is False
    page.locator('#toast button').click()
    assert text(page, '#hero') == 'MOP 210' and writes(page) == 2
    page.evaluate('window.__db.writes.length = 0')
    page.locator('#price').fill('400')
    page.locator('#who [data-member="姐姐"]').check(force=True)
    page.locator('#markPlan').click()
    assert text(page, '#hero') == 'MOP 80' and writes(page) == 1
    assert page.locator('#price').input_value() == '' and page.locator('#verdict').is_hidden()
    assert '已記為已用：券 MOP 130' in text(page, '#toast')
    saved = page.evaluate("window.__db.root.campaigns['2026R2'].weeks['2026R2-W1'].coupons.e1")
    assert saved['used'] is True and saved['redemption']['actualSpendCents'] - saved['redemption']['actualPaidCents'] == 11000
    page.locator('#toast button').click()
    assert text(page, '#hero') == 'MOP 210' and writes(page) == 2
    page.locator('#price').fill('400'); page.locator('#merchantOk').check()
    page.locator('#markPlan').click()
    assert page.evaluate("window.__db.root.campaigns['2026R2'].weeks['2026R2-W1'].coupons.d2.used") is True
    assert '已記為已用：券 MOP 132' in text(page, '#toast') and not page.locator('#merchantBox').is_visible()
    page.locator('#usedBox summary').click()
    assert '大豐 20 商戶' in text(page, '#usedList')
    page.locator('#usedBox summary').click()
    page.locator('#toast button').click()
    assert page.evaluate("window.__db.root.campaigns['2026R2'].weeks['2026R2-W1'].coupons.d2.used") is False
    assert text(page, '#hero') == 'MOP 210' and writes(page) == 4
    print('3 submit plan and undo PASS')

    # 3b. Leaving to pay in another app reloads the page: the price and the plan are still there.
    q = open_page(browser, SAT)  # its own phone, so the checks after this one start where 3 left off
    q.locator('#price').fill('400'); q.locator('#merchantOk').check()
    planned = text(q, '#useList')
    q.reload()
    assert q.locator('#price').input_value() == '400' and q.locator('#merchantOk').is_checked()
    assert text(q, '#useList') == planned and text(q, '#verdict').startswith('券減 MOP 132，')
    q.locator('#merchantOk').uncheck()
    q.reload()
    assert not q.locator('#merchantOk').is_checked() and '合計 130 400 270' in text(q, '#useList')
    # Cleared or paid: gone after a reload too.
    q.locator('#clearPrice').click()
    q.reload()
    assert q.locator('#price').input_value() == '' and q.locator('#verdict').is_hidden()
    q.locator('#price').fill('400')
    q.locator('#markPlan').click()
    q.reload()
    assert q.locator('#price').input_value() == ''
    q.close()
    # Hours later, or in a new week, an old price is not brought back.
    q = open_page(browser, SAT)
    q.locator('#price').fill('400')
    q.clock.fast_forward('02:01:00')
    q.reload()
    assert q.locator('#price').input_value() == ''
    q.locator('#price').fill('400')
    q.clock.fast_forward('01:00:00')
    q.reload()
    assert q.locator('#price').input_value() == '400'
    assert not q.errors, q.errors
    q.close()
    q = open_page(browser, datetime(2026, 10, 15, 15, 30, tzinfo=timezone.utc))  # Thursday 23:30 in Macau
    q.locator('#price').fill('400')
    q.clock.fast_forward('01:00:00')  # Friday: a new week
    q.reload()
    assert q.locator('#price').input_value() == ''
    q.close()
    print('3b price kept across a reload PASS')

    # 3c. A shop selling cash vouchers in hundreds: tick the option, pay the first checkout, undo, untick to go back.
    q = open_page(browser, SAT)
    assert q.locator('#roundBox').is_visible() and not q.locator('#roundOk').is_checked()
    q.locator('#roundOk').check()
    assert q.locator('.price').is_hidden() and q.locator('#markPlan').is_hidden() and q.locator('#merchantBox').is_hidden()
    assert text(q, '#verdict') == '分 1 次結帳，剛好用 MOP 200，還剩 MOP 10'
    listing = text(q, '#useList')
    assert listing.startswith('抽中 給商家 自付 合計 200 600 400 第 1 次'), listing
    assert '結帳 200 600 400 第 1 次已付款，記為已用 剩下的券用完要再付 MOP 100 比剛好多付 MOP 70 第 2 次 抽中 給商家 自付 姐姐中銀 10 10 100 90 結帳 10 100 90' in listing, listing
    assert q.locator('#useList [data-paid]').count() == 1 and fits(q) and not spills(q)
    # Only some of the family: 姐姐's vouchers leave the plan.
    q.locator('#who [data-member="姐姐"]').uncheck(force=True)
    assert text(q, '#verdict') == '分 1 次結帳，券全部剛好用完' and '姐姐' not in text(q, '#useList')
    q.locator('#who [data-member="姐姐"]').check(force=True)
    # The option is still on after a trip to the payment app.
    q.reload()
    assert q.locator('#roundOk').is_checked() and text(q, '#verdict') == '分 1 次結帳，剛好用 MOP 200，還剩 MOP 10'
    q.locator('#useList [data-paid]').click()
    assert text(q, '#hero') == 'MOP 10' and '已記為已用：券 MOP 200' in text(q, '#toast')
    stored = q.evaluate("window.__db.root.campaigns['2026R2'].weeks['2026R2-W1'].coupons")
    assert [k for k in ('a1', 'b1', 'b2', 'd1', 'e1', 'e2') if stored[k]['used']] == ['a1', 'b1', 'b2', 'd1', 'e1']
    assert stored['e1']['redemption']['actualSpendCents'] == 30000 and stored['b1']['redemption']['actualSpendCents'] == 18000
    assert text(q, '#verdict') == '沒有剛好整百的結帳' and '第 1 次 抽中 給商家 自付 姐姐中銀 10 10 100 90' in text(q, '#useList')
    q.locator('#toast button').click()
    assert text(q, '#hero') == 'MOP 210' and text(q, '#verdict') == '分 1 次結帳，剛好用 MOP 200，還剩 MOP 10'
    assert not any(c['used'] for k, c in q.evaluate("window.__db.root.campaigns['2026R2'].weeks['2026R2-W1'].coupons").items() if k != 'u1')
    # Untick: back to typing a price, exactly as before.
    q.locator('#roundOk').uncheck()
    assert q.locator('.price').is_visible() and q.locator('#verdict').is_hidden() and '全家 210 630 420' in text(q, '#useList')
    q.reload()
    assert not q.locator('#roundOk').is_checked() and q.locator('.price').is_visible()
    assert not q.errors, q.errors
    q.close()
    print('3c checkouts in hundreds PASS')

    # 4. One wallet: open, back out three ways, then confirm and undo from the used list.
    row = page.locator('[data-use="媽媽|工銀"]')
    row.click()
    assert page.locator('#sheet').is_visible()
    assert text(page, '#sheetBody') == '50 10 給商家 MOP 180 券減 MOP 60 自付 MOP 120'
    page.go_back()
    page.wait_for_function("!document.querySelector('#sheet').open")
    assert page.locator('#use').is_visible() and writes(page) == 4
    row.click(); page.keyboard.press('Escape'); page.wait_for_function("!document.querySelector('#sheet').open")
    row.click(); page.locator('#sheetCancel').click(); page.wait_for_function("!document.querySelector('#sheet').open")
    assert writes(page) == 4
    # Only one of the wallet's coupons this time: untick the other. With none ticked there is nothing to save.
    row.click()
    boxes = page.locator('#sheetBody input')
    boxes.nth(0).uncheck(force=True)
    assert text(page, '#figures') == '給商家 MOP 30 券減 MOP 10 自付 MOP 20' and page.locator('#sheetOk').is_enabled()
    boxes.nth(1).uncheck(force=True)
    assert page.locator('#sheetOk').is_disabled()
    boxes.nth(1).check(force=True)
    page.locator('#sheetOk').click()
    coupons = "window.__db.root.campaigns['2026R2'].weeks['2026R2-W1'].coupons"
    assert page.evaluate(f'{coupons}.b2.used') is True and page.evaluate(f'{coupons}.b1.used') is False
    assert page.evaluate(f'{coupons}.b2.redemption.actualSpendCents') == 3000 and page.evaluate(f'{coupons}.b2.redemption.actualPaidCents') == 2000
    assert text(page, '#hero') == 'MOP 200' and '已記為已用：券 MOP 10' in text(page, '#toast') and '工銀 50 50 150 100' in text(page, '#useList')
    page.wait_for_function("!history.state")
    page.locator('#toast button').click()
    assert text(page, '#hero') == 'MOP 210'
    page.locator('[data-use="爸爸|MPay"]').click()  # a single coupon: nothing to choose
    assert page.locator('#sheetBody input').count() == 0 and text(page, '#sheetBody') == '給商家 MOP 60 券減 MOP 20 自付 MOP 40'
    page.locator('#sheetCancel').click(); page.wait_for_function("!history.state")
    row.click(); page.locator('#sheetOk').click()
    assert text(page, '#hero') == 'MOP 150' and text(page, '#usedSummary') == '已用電子券 MOP 110'
    page.wait_for_function("!history.state")
    # Used coupons: what the shops got and what was paid; open one, back out, then take it back.
    page.locator('#usedBox summary').click()
    assert text(page, '#usedList') == '抽中 給商家 自付 全家 110 330 220 媽媽 抽中 給商家 自付 工銀 50 10 60 180 120 昌哥 抽中 給商家 自付 MPay 50 50 150 100'
    before = writes(page)
    page.locator('#usedList [data-used]', has_text='工銀').click()
    assert text(page, '#sheetTitle') == '媽媽 · 工銀' and text(page, '#sheetBody') == '給商家 MOP 180 券減 MOP 60 自付 MOP 120'
    page.go_back()
    page.wait_for_function("!document.querySelector('#sheet').open")
    assert writes(page) == before and text(page, '#hero') == 'MOP 150'
    page.locator('#usedList [data-used]', has_text='工銀').click(); page.locator('#sheetOk').click()
    assert text(page, '#hero') == 'MOP 210' and '已復原' in text(page, '#toast') and text(page, '#usedSummary') == '已用電子券 MOP 50'
    page.wait_for_function("!history.state")
    page.locator('#usedBox summary').click()
    print('4 one wallet: back, cancel, confirm, undo PASS')

    # 5. Tabs and the browser back button.
    page.locator('.tabs [data-tab="register"]').click()
    assert page.locator('#register').is_visible() and page.locator('#use').is_hidden()
    assert text(page, '#regCaption') == '已登記 5 / 23'
    assert '工銀 50 10 —' in text(page, '#regList') and '大豐 20 商戶 —' in text(page, '#regList') and '中銀 100 10 禮遇' in text(page, '#regList')
    assert page.locator('#weekList').is_hidden()  # folded away until asked for
    page.locator('#weeksBox summary').click()
    assert text(page, '#weekList') == '抽中 給商家 自付 全期 260 150 100 本週 10/9 – 10/15 260 150 100'
    page.locator('#weeksBox summary').click()
    page.go_back()
    assert page.locator('#use').is_visible()
    page.go_forward()
    assert page.locator('#register').is_visible()
    page.reload()  # still on #register: loading the site always starts on 用券, whatever page was showing last time
    page.wait_for_function("document.querySelector('#hero').textContent")
    assert page.locator('#use').is_visible() and page.locator('#register').is_hidden() and not page.evaluate('location.hash')
    page.locator('.tabs [data-tab="register"]').click()
    print('5 tabs and back PASS')

    # 6. Register a wallet, edit it, and see a used wallet locked.
    before = writes(page)
    page.locator('[data-reg="媽媽|MPay"]').click()
    assert page.locator('#sheetOk').is_disabled()
    page.locator('input[name="draw0"][value="20"]').check(force=True)
    page.locator('input[name="draw1"][value="zero"]').check(force=True)
    assert page.locator('#sheetOk').is_disabled()
    page.go_back()  # leaving without saving writes nothing
    page.wait_for_function("!document.querySelector('#sheet').open")
    assert writes(page) == before and page.locator('#register').is_visible()
    page.locator('[data-reg="媽媽|MPay"]').click()
    for index, value in enumerate(('20', 'merchant', '100')):
        page.locator(f'input[name="draw{index}"][value="{value}"]').check(force=True)
    page.locator('#sheetOk').click()
    assert '已儲存：媽媽 · MPay' in text(page, '#toast')
    assert 'MPay 20 商戶 100' in text(page, '#regList') and text(page, '#regCaption') == '已登記 6 / 23' and text(page, '#badge') == '17'
    assert writes(page) == before + 1
    page.wait_for_function("!history.state")
    page.locator('[data-reg="媽媽|MPay"]').click()
    assert page.locator('input[name="draw2"]:checked').get_attribute('value') == '100'
    page.locator('input[name="draw2"][value="10"]').check(force=True)
    page.locator('#sheetOk').click()
    change = page.evaluate('Object.values(window.__db.writes.at(-1).changes)')
    assert len(change) == 6 and change.count(None) == 3
    assert 'MPay 20 商戶 10' in text(page, '#regList')
    page.wait_for_function("!history.state")
    page.locator('[data-reg="昌哥|MPay"]').click()
    assert page.locator('#sheetOk').is_hidden() and text(page, '#sheetCancel') == '關閉'
    assert page.locator('#sheetBody fieldset:disabled').count() == 3
    page.locator('#sheetCancel').click()
    page.wait_for_function("!history.state")
    page.locator('.tabs [data-tab="use"]').click()
    assert text(page, '#hero') == 'MOP 240' and '小計 110 330 220' in text(page, '#useList')
    print('6 register, edit, locked PASS')

    # 7. Wallet settings.
    page.locator('.tabs [data-tab="register"]').click()
    page.locator('#walletBox summary').click()
    page.locator('[data-wallet="妹妹|MPay"]').uncheck(force=True)
    assert text(page, '#regCaption') == '已登記 6 / 22'
    assert page.evaluate("window.__db.root.campaigns['2026R2'].settings.wallets['妹妹'].MPay") is False
    page.locator('[data-wallet="妹妹|MPay"]').check(force=True)
    assert text(page, '#regCaption') == '已登記 6 / 23'
    print('7 wallet settings PASS')

    # 8. A failed save says so and changes nothing.
    page.locator('.tabs [data-tab="use"]').click()
    page.evaluate('window.__db.failNext = true')
    page.locator('[data-use="爸爸|MPay"]').click(); page.locator('#sheetOk').click()
    page.wait_for_function("document.querySelector('#toast').textContent.includes('儲存失敗')")
    assert text(page, '#hero') == 'MOP 240'
    assert fits(page) and not page.errors, page.errors
    page.close()

    # Offline: the SDK never loaded, so nothing can be saved, and the page says so.
    page = browser.new_page(viewport={'width': 375, 'height': 780})
    page.route(OUTSIDE, lambda route: route.abort())
    page.goto(URL)
    assert page.locator('#caption').inner_text() != ''
    page.close()
    print('8 failed save and offline load PASS')

    # 9. Days: last day, new week on Friday, weekday badge, campaign over.
    page = open_page(browser, datetime(2026, 10, 15, 4, tzinfo=timezone.utc))
    assert text(page, '#caption') == '本週未用電子券 · 今晚到期'
    assert 'urgent' in page.locator('#hero').get_attribute('class') and page.locator('#badge').is_hidden()
    page.clock.set_fixed_time(datetime(2026, 10, 15, 16, 1, tzinfo=timezone.utc))  # Friday 00:01 in Macau
    page.clock.run_for(61000)
    assert text(page, '#hero') == 'MOP 0' and text(page, '#caption') == '本週未用電子券 · 週四到期'
    assert page.locator('.price').is_hidden() and text(page, '#badge') == '23'
    page.locator('#useList a').click()
    assert page.locator('#register').is_visible() and text(page, '#regCaption') == '已登記 0 / 23'
    # Earlier weeks: open one, read it, and leave by back and by the button. Nothing is written.
    page.locator('#weeksBox summary').click()
    assert text(page, '#weekList') == '抽中 給商家 自付 全期 260 150 100 本週 10/16 – 10/22 0 0 0 第 1 週 10/9 – 10/15 260 150 100'
    page.locator('[data-week="2026R2-W1"]').click()
    assert text(page, '#sheetTitle') == '第 1 週 · 10/9 – 10/15' and page.locator('#sheetOk').is_hidden() and text(page, '#sheetCancel') == '關閉'
    sheet = text(page, '#sheetBody')
    for expected in ('抽中 MOP 260 已用 MOP 50 給商家 MOP 150 自付 MOP 100 手氣王 姐姐 · MOP 110 最旺錢包 中銀 · MOP 110 商戶券 1 張 禮遇券 1 張 爸爸 抽中 給商家 自付 MPay 20 — — 20 0 0', '媽媽 抽中 給商家 自付 工銀 50 10 — 60 0 0 大豐 20 商戶 — 20 0 0 小計 80 0 0', '姐姐 抽中 給商家 自付 中銀 100 10 禮遇 110 0 0', '昌哥 抽中 給商家 自付 MPay 50 — — 50 150 100'):
        assert expected in sheet, (expected, sheet)
    assert page.locator('#sheetBody input').count() == 0
    # A payment nobody recorded at the time: open the wallet inside the week, tick the coupon, save. Then take it back.
    past = "window.__db.root.campaigns['2026R2'].weeks['2026R2-W1'].coupons"
    page.locator('[data-past="2026R2-W1|媽媽|工銀"]').click()
    assert text(page, '#sheetTitle') == '第 1 週 · 媽媽 · 工銀' and text(page, '#sheetCancel') == '返回'
    assert page.locator('#sheetBody input').count() == 2 and page.locator('#sheetBody input:checked').count() == 0 and page.locator('#sheetOk').is_disabled()
    page.locator('#sheetCancel').click()  # back to the week, nothing written
    assert text(page, '#sheetTitle') == '第 1 週 · 10/9 – 10/15' and writes(page) == 0
    page.locator('[data-past="2026R2-W1|媽媽|工銀"]').click()
    page.locator('#sheetBody input').nth(0).check(force=True)
    assert text(page, '#figures') == '給商家 MOP 150 券減 MOP 50 自付 MOP 100'
    page.locator('#sheetOk').click()
    assert text(page, '#sheetTitle') == '第 1 週 · 10/9 – 10/15' and '工銀 50 10 — 60 150 100' in text(page, '#sheetBody') and '已用 MOP 100' in text(page, '#sheetBody')
    assert page.evaluate(f'{past}.b1.used') is True and page.evaluate(f'{past}.b2.used') is False and writes(page) == 1
    assert page.evaluate(f'{past}.b1.redemption.date') == '2026-10-15' and page.evaluate(f'{past}.b1.redemption.actualPaidCents') == 10000
    assert page.evaluate('window.__db.writes.at(-1).path') == 'campaigns/2026R2/weeks/2026R2-W1'
    page.locator('[data-past="2026R2-W1|媽媽|工銀"]').click()
    assert page.locator('#sheetBody input:checked').count() == 1 and page.locator('#sheetOk').is_disabled()
    page.locator('#sheetBody input').nth(0).uncheck(force=True)
    page.locator('#sheetOk').click()
    assert page.evaluate(f'{past}.b1.used') is False and page.evaluate(f"'redemption' in {past}.b1") is False and writes(page) == 2
    assert '工銀 50 10 — 60 0 0' in text(page, '#sheetBody')
    page.locator('[data-past="2026R2-W1|媽媽|大豐"]').click()  # a merchant coupon counts too
    for index in (0, 1):
        page.locator('#sheetBody input').nth(index).check(force=True)
    assert text(page, '#figures') == '給商家 MOP 100 券減 MOP 32 自付 MOP 68'
    page.locator('#sheetCancel').click()
    assert writes(page) == 2
    page.go_back()
    page.wait_for_function("!document.querySelector('#sheet').open")
    assert page.locator('#register').is_visible() and page.locator('#weekList').is_visible()
    page.locator('[data-week="2026R2-W2"]').click()
    assert text(page, '#sheetTitle') == '本週 · 10/16 – 10/22' and text(page, '#sheetBody') == '沒有登記'
    page.locator('#sheetCancel').click()
    page.wait_for_function("!history.state")
    page.locator('[data-week="all"]').click()  # the whole campaign
    assert text(page, '#sheetTitle') == '全期' and '手氣王 姐姐 · MOP 110' in text(page, '#sheetBody') and '媽媽 抽中 給商家 自付 工銀 60 0 0 大豐 20 0 0 小計 80 0 0' in text(page, '#sheetBody') and '昌哥 抽中 給商家 自付 MPay 50 150 100' in text(page, '#sheetBody')
    page.keyboard.press('Escape')
    page.wait_for_function("!history.state")
    with page.expect_download() as download:
        page.locator('#export').click()
    assert download.value.suggested_filename == '消費券備份-2026-10-16.json' and '已匯出備份' in text(page, '#toast')
    backup = json.loads(Path(download.value.path()).read_text(encoding='utf-8'))
    assert backup['weeks']['2026R2-W1']['coupons']['e1']['amount'] == 100 and backup['settings']['wallets']['爸爸']['MPay'] is True
    assert writes(page) == 2 and fits(page)
    page.close()
    page = open_page(browser, datetime(2026, 10, 14, 4, tzinfo=timezone.utc))
    assert text(page, '#caption') == '本週未用電子券 · 明晚到期'
    page.close()
    page = open_page(browser, datetime(2026, 12, 20, 4, tzinfo=timezone.utc))
    assert text(page, '#caption') == '活動已結束' and text(page, '#hero') == '' and page.locator('.price').is_hidden()
    page.locator('.tabs [data-tab="register"]').click()
    page.locator('#weeksBox summary').click()
    assert page.locator('[data-week]').count() == 11 and '本週' not in text(page, '#weekList') and '第 10 週 12/11 – 12/17 0 0 0' in text(page, '#weekList')
    page.locator('[data-week="2026R2-W1"]').click()
    assert '工銀 50 10 — 60 0 0' in text(page, '#sheetBody')
    page.locator('[data-past="2026R2-W1|昌哥|MPay"]').click()  # still possible after the campaign
    page.locator('#sheetBody input').nth(0).uncheck(force=True)
    page.locator('#sheetOk').click()
    assert page.evaluate("window.__db.root.campaigns['2026R2'].weeks['2026R2-W1'].coupons.u1.used") is False and '昌哥 抽中 給商家 自付 MPay 50 — — 50 0 0' in text(page, '#sheetBody')
    page.keyboard.press('Escape')
    assert not page.errors, page.errors
    page.close()
    print('9 last day, new week, campaign over PASS')

    # 10. Small and large screens.
    for width in (320, 1280):
        page = open_page(browser, SAT, width)
        page.locator('#price').fill('700')
        assert fits(page), width
        assert not spills(page), (width, spills(page))
        page.locator('#price').fill('')
        # A family's real totals run to five digits with cents: they must still fit side by side.
        page.evaluate("firebase.database().ref('campaigns/2026R2/weeks/2026R2-W1/coupons/u1').update({ redemption: { transactionId: 't1', actualSpendCents: 1561240, actualPaidCents: 1071050 } })")
        page.locator('#usedBox summary').click()
        assert '昌哥 抽中 給商家 自付 MPay 50 50 15,612 10,711' in text(page, '#usedList') and not spills(page), (width, spills(page))
        page.locator('.tabs [data-tab="register"]').click()
        page.locator('#weeksBox summary').click()
        assert '全期 260 15,612 10,711' in text(page, '#weekList') and not spills(page), (width, spills(page))
        page.locator('[data-week="2026R2-W1"]').click()
        assert '昌哥 抽中 給商家 自付 MPay 50 — — 50 15,612 10,711' in text(page, '#sheetBody')
        assert fits(page) and not spills(page), (width, spills(page))
        page.close()
    print('10 320px and 1280px PASS')
    browser.close()

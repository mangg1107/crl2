"""Exercise the real game page with local assets and mocked API responses only."""
from pathlib import Path
from statistics import quantiles
from time import perf_counter

from playwright.sync_api import sync_playwright

PUBLIC = Path(__file__).resolve().parents[1] / "public"
players = [dict(id=i, name=f"참가자{i}", red=100, blue=50, gameLimits={"roulette": None}) for i in range(1, 41)]
requests = []
POCKETS = [0, "00", *range(1, 37)]
errors = []
unexpected_posts = []
card_requests = []
conversions = []
recorded = True


def respond(route):
    url = route.request.url
    if not url.startswith("https://crl.test/"):
        return route.abort()
    path = url.split("?", 1)[0].removeprefix("https://crl.test/")
    if path == "api/settings/game-results":
        return route.fulfill(json={"enabled": recorded})
    if path == "api/players":
        return route.fulfill(json=players)
    if path == "api/logs":
        return route.fulfill(json=[])
    if path == "api/rates":
        return route.fulfill(json=dict(red=0.3, blue=0.1, green=5, yellow=10, white=15))
    if path == "api/convert":
        conversions.append(route.request.post_data_json)
        return route.fulfill(status=409, json={"error": "환율이 변경되었습니다."})
    if path.startswith(("api/blackjack/", "api/baccarat/")):
        body = route.request.post_data_json
        card_requests.append((path, body))
        state = dict(playerId=body["playerId"], recorded=True, bet=2, color="red",
                     playerCards=["H-7", "C-9"], dealerCards=["D-7", "C-10"], dealerDraws=[],
                     playerValue=16, dealerValue=17, bankerCards=["D-7", "C-10"],
                     playerTotal=6, bankerTotal=7, side="PLAYER", remainingCards=48,
                     turnId="original", done=path.endswith("/action"), result="패배", outcome="BANKER")
        return route.fulfill(json={"state": state})
    if path == "api/game":
        body = route.request.post_data_json
        requests.append(body)
        i = len(requests)
        if i == 101:
            return route.fulfill(status=503, json={"error": "unavailable"})
        if i == 102:
            return route.fulfill(status=409, json={"error": "이미 정산된 룰렛입니다."})
        if i == 103:
            return route.fulfill(status=408, json={"error": "timeout"})
        if i in (105, 106, 107):
            return route.abort()
        n = POCKETS[(i - 1) % len(POCKETS)]
        log = dict(id=i, type="roulette", text=f"결과: {n}", createdAt="2026-01-01T00:00:00Z")
        return route.fulfill(json=dict(ok=True, recorded=True, result=n, win=n == "00",
                                      players=[players[0]], logs=[log]))
    if path in {"game.html", "exchange.html", "chip-math.js", "ui.js", "players.js", "logs.js",
                "styles.css", "theme.css", "chip.svg"}:
        return route.fulfill(path=PUBLIC / path)
    if route.request.method == "POST":
        unexpected_posts.append(path)
    route.abort()


with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="msedge", headless=True)
    page = browser.new_page()
    page.set_default_timeout(5000)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.route("**/*", respond)
    page.goto("https://crl.test/game.html")
    page.wait_for_selector("#roulettePlay:enabled")
    assert page.locator("#playerId option").count() == 40
    page.fill("#amount", "0")
    for width in [390, 1280]:
        page.set_viewport_size({"width": width, "height": 900})
        page.click('[aria-label="0 · 그린"]')
        page.click('[aria-label="00 · 그린"]')
        assert page.input_value("#rouletteDetail") == "0, 00"
        page.fill("#rouletteDetail", "")
    page.click('[aria-label="00 · 그린"]')
    timings = []
    for i in range(100):
        start = perf_counter()
        locked = page.evaluate("""count => {
          for (let j = 0; j < count; j++) document.querySelector('#roulettePlay').click();
          return ['#playerId', '#gameType', '#amount', '#rouletteDetail', '#gameResultsSettingButton',
                  '#number-board button', '#roulettePlay'].every(s => document.querySelector(s).matches(':disabled'));
        }""", 100 if i == 0 else 1)
        assert locked
        page.wait_for_function("document.querySelector('#roulettePlay').matches(':enabled')")
        timings.append((perf_counter() - start) * 1000)
        assert len(requests) == i + 1
        n = POCKETS[i % len(POCKETS)]
        assert requests[-1]["extra"]["detail"] == "00"
        assert page.locator("[data-winner]").inner_text() == str(n)
        assert f"당첨 번호 {n} ·" in page.inner_text("#rouletteResult")
        assert page.locator(".log-item").first.inner_text().endswith(f"결과: {n}")
    assert len({r["requestId"] for r in requests}) == 100
    assert requests[0]["expected"] == dict(recorded=True, balance=100, limit=None)
    page.click("#roulettePlay")
    page.wait_for_selector("#roulettePlay:enabled")
    assert not page.locator("[data-winner]").count()
    page.click("#roulettePlay")
    page.wait_for_selector("#roulettePlay:enabled")
    assert requests[-1] == requests[-2]
    assert "이미 정산" in page.inner_text("#rouletteResult")
    assert page.locator(".log-item").count() == 100
    page.select_option("#playerId", "2")
    page.select_option("#color", "blue")
    page.fill("#amount", "7")
    page.select_option("#rouletteBetType", "column")
    page.select_option("#rouletteDetailSelect", "3")
    page.click("#roulettePlay")
    page.wait_for_selector("#roulettePlay:enabled")
    page.reload()
    page.wait_for_selector("#roulettePlay:enabled")
    assert len(requests) == 103 and "재시도" in page.inner_text("#roulettePlay")
    assert page.input_value("#playerId") == "2" and page.input_value("#color") == "blue"
    assert page.input_value("#amount") == "7" and page.input_value("#rouletteDetailSelect") == "3"
    page.click("#roulettePlay")
    page.wait_for_selector("#roulettePlay:enabled")
    assert requests[-1] == requests[-2]
    page.reload()
    page.wait_for_selector("#roulettePlay:enabled")
    assert "재시도" not in page.inner_text("#roulettePlay")
    page.fill("#rouletteDetail", "0, 00")
    page.click("#roulettePlay")
    page.wait_for_selector("#roulettePlay:enabled")
    players[0]["red"] -= 1
    page.reload()
    page.wait_for_selector("#rouletteClear:enabled")
    assert page.locator("#roulettePlay").is_disabled()
    assert page.locator('#number-board [aria-pressed="true"]').count() == 2
    page.once("dialog", lambda dialog: dialog.accept())
    page.click("#rouletteClear")
    page.wait_for_selector("#roulettePlay:enabled")
    for value in ["", "-1", "1.5"]:
        page.fill("#amount", value)
        page.click("#roulettePlay")
        assert "정수" in page.inner_text("#rouletteResult")
    # Blank bets must not be submitted as zero. Bad participant counts must
    # neither rebuild a large form nor settle using the previous selection.
    dialogs = []

    def dismiss_dialog(dialog):
        dialogs.append(dialog.message)
        dialog.dismiss()

    page.on("dialog", dismiss_dialog)
    page.select_option("#gameType", "blackjack")
    page.fill("#amount", "")
    assert "정수" in page.inner_text("#balanceHint")
    page.get_by_role("button", name="블랙잭 시작").click()
    assert "수량" in dialogs[-1]
    assert not card_requests
    for game, button in [("blackjack", "#standButton"), ("baccarat", "#baccaratStandButton")]:
        page.select_option("#gameType", game)
        page.select_option("#playerId", "1")
        page.fill("#amount", "2")
        page.evaluate("kind => { for(let i = 0; i < 10; i++) playCard(kind, 'start'); }", game)
        page.wait_for_selector(f"{button}:enabled")
        assert [path for path, _ in card_requests] == [f"api/{game}/start"]
        assert card_requests[0][1]["expectedRecorded"] is True
        page.reload()
        page.wait_for_selector("#roulettePlay:enabled")
        page.select_option("#gameType", game)
        page.select_option("#playerId", "1")
        page.get_by_role("button", name="이어하기").click()
        page.wait_for_selector(f"{button}:enabled")
        assert "참가자1 · Red 2칩" in page.inner_text(f"#{game}State")
        page.select_option("#playerId", "2")
        page.click(button)
        assert len(card_requests) == 2 and "이어하기" in dialogs[-1]
        page.select_option("#playerId", "1")
        page.click(button)
        page.wait_for_function("selector => document.querySelector(selector).disabled", arg=button)
        assert len(card_requests) == 3
        assert card_requests[-1] == (f"api/{game}/action", {"action": "stand", "playerId": 1, "turnId": "original"})
        card_requests.clear()
    page.fill("#amount", "0")
    for game, prefix, start_game, too_many in [
        ("groupblackjack", "groupBlackjack", "settleGroupBlackjack", "7"),
        ("formulahighlow", "formula", "startFormulaHighLow", "21"),
        ("russianroulette", "russian", "startRussianRoulette", "41"),
    ]:
        page.select_option("#gameType", game)
        count = page.locator(f"#{prefix}ParticipantCount")
        rows = page.locator(f"#{prefix}ParticipantInputs .participant-row")
        count.fill("3")
        assert rows.count() == 3
        for value in ["", "2.5", too_many, "1000000000"]:
            count.fill(value)
            assert rows.count() == 3
            before = len(dialogs)
            page.click(f"button[onclick='{start_game}()']")
            assert len(dialogs) == before + 1 and "참가" in dialogs[-1]
    assert not unexpected_posts, unexpected_posts
    page.evaluate("sessionStorage.setItem('crl2.pendingRoulette', '{')")
    page.reload()
    page.wait_for_selector("#rouletteClear:enabled")
    page.wait_for_function("document.querySelector('#rouletteResult').textContent.includes('다릅니다')")
    assert page.locator("#roulettePlay").is_disabled()
    page.click("#rouletteClear")
    assert page.locator("#roulettePlay").is_disabled()  # Dismissed the confirmation.
    assert len(requests) == 105
    page.evaluate("sessionStorage.removeItem('crl2.pendingRoulette')")
    recorded = False
    page.reload()
    page.wait_for_selector("#roulettePlay:enabled")
    page.fill("#rouletteDetail", "00")
    page.click("#roulettePlay")
    page.wait_for_selector("#roulettePlay:enabled")
    assert "연습" in page.inner_text("#rouletteResult")
    assert page.locator("#rouletteClear").is_hidden()
    recorded = True
    page.add_init_script("Object.defineProperty(window, 'sessionStorage', { get() { throw Error(); } })")
    page.reload()
    page.wait_for_selector("#roulettePlay:enabled")
    page.fill("#rouletteDetail", "00")
    page.click("#roulettePlay")
    page.wait_for_selector("#roulettePlay:enabled")
    assert "사라집니다" in page.inner_text("#rouletteResult")
    page.click("#roulettePlay")
    page.wait_for_selector("#roulettePlay:enabled")
    assert len(requests) == 108 and requests[-2] == requests[-1]
    page.goto("https://crl.test/exchange.html")
    page.wait_for_selector("#rate-settings:enabled")
    page.get_by_role("button", name="색상 환전").click()
    page.select_option("#fromColor", "red")
    page.select_option("#toColor", "blue")
    page.fill("#convertAmount", "1")
    assert "Blue 3개" in page.inner_text("#convertHint")
    page.evaluate("window.messages = []; ui.notify = message => window.messages.push(message)")
    page.fill("#convertAmount", "1.5")
    page.get_by_role("button", name="환전하기").click()
    assert not conversions and "정수" in page.evaluate("window.messages.at(-1)")
    page.fill("#convertAmount", "1")
    page.get_by_role("button", name="환전하기").click()
    page.wait_for_function("window.messages.at(-1).includes('환율')")
    assert len(conversions) == 1 and conversions[0]["expectedRates"]["red"] == 0.3
    assert not errors, errors
    browser.close()
    print(f"100 spins, mock API, p95 {quantiles(timings, n=20)[-1]:.1f} ms")

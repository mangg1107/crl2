"""Exercise the real game page with local assets and mocked API responses only."""
from pathlib import Path
from statistics import quantiles
from time import perf_counter

from playwright.sync_api import sync_playwright

PUBLIC = Path(__file__).resolve().parents[1] / "public"
players = [dict(id=i, name=f"참가자{i}", red=100, gameLimits={"roulette": None}) for i in range(1, 41)]
requests = []
POCKETS = [0, "00", *range(1, 37)]
errors = []


def respond(route):
    url = route.request.url
    if not url.startswith("https://crl.test/"):
        return route.abort()
    path = url.split("?", 1)[0].removeprefix("https://crl.test/")
    if path == "api/settings/game-results":
        return route.fulfill(json={"enabled": True})
    if path == "api/players":
        return route.fulfill(json=players)
    if path == "api/logs":
        return route.fulfill(json=[])
    if path == "api/game":
        body = route.request.post_data_json
        requests.append(body)
        i = len(requests)
        if i == 101:
            return route.fulfill(status=503, json={"error": "unavailable"})
        if i == 102:
            return route.fulfill(status=409, json={"error": "이미 정산된 룰렛입니다."})
        n = POCKETS[(i - 1) % len(POCKETS)]
        log = dict(id=i, type="roulette", text=f"결과: {n}", createdAt="2026-01-01T00:00:00Z")
        return route.fulfill(json=dict(ok=True, recorded=True, result=n, win=n == "00",
                                      players=[players[0]], logs=[log]))
    if path in {"game.html", "ui.js", "players.js", "logs.js", "styles.css", "theme.css", "chip.svg"}:
        return route.fulfill(path=PUBLIC / path)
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
    for value in ["", "-1", "1.5"]:
        page.fill("#amount", value)
        page.click("#roulettePlay")
        assert "정수" in page.inner_text("#rouletteResult")
    assert len(requests) == 102
    assert not errors, errors
    browser.close()
    print(f"100 spins, mock API, p95 {quantiles(timings, n=20)[-1]:.1f} ms")

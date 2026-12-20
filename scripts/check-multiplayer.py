"""Test only multiplayer controls with local assets and intercepted API calls."""
from pathlib import Path
from playwright.sync_api import sync_playwright

PUBLIC = Path(__file__).resolve().parents[1] / "public"
players = [dict(id=i, name=f"Player {i}", red=50) for i in range(1, 3)]
requests, errors, alerts = [], [], []


def respond(route):
    if not route.request.url.startswith("https://crl.test/"):
        return route.abort()
    path = route.request.url.removeprefix("https://crl.test/").split("?")[0]
    if path in {"game.html", "players.js", "logs.js", "ui.js", "theme.css", "styles.css", "chip.svg"}:
        return route.fulfill(path=PUBLIC / path)
    data = {"api/players": players, "api/logs": [], "api/settings/game-results": {"enabled": True}}
    if path in data:
        return route.fulfill(json=data[path])
    if route.request.method != "POST":
        return route.abort()
    requests.append((path, route.request.post_data_json))
    state = dict(id="saved", recorded=True, participants=players, pot=10, color="red", bet=5)
    if path in {"api/pvp-blackjack/start", "api/pvp/action"}:
        state.update(gameType="pvpblackjack", playerOne=players[0], playerTwo=players[1],
                     activePlayerName="Player 1", playerOneCards=["D-2"], playerTwoCards=["C-3"],
                     turnId="first", turn="playerOne", remainingCards=50)
        if path.endswith("action"):
            state.update(turnId="next", turn="playerTwo", activePlayerName="Player 2")
            return route.fulfill(status=409, json=dict(state=state, error="stale"))
    elif path == "api/russian-roulette/current":
        state.update(activePlayers=players, eliminatedPlayers=[], round=3)
    elif path == "api/formula-high-low/current":
        state.update(stage="input", participants=[dict(p, numbers=[2, 3], operators=["+"]) for p in players])
    elif path == "api/russian-roulette/trigger":
        return route.fulfill(status=400, json=dict(code="SESSION_ENDED", error="ended"))
    elif path == "api/group-blackjack/settle":
        attempt = sum(url == path for url, _ in requests)
        if attempt == 1:
            return route.fulfill(status=408, json=dict(error="timeout"))
        if attempt == 2:
            return route.fulfill(status=409, json=dict(error="setting changed"))
        return route.fulfill(status=409, json=dict(code="GROUP_BLACKJACK_ALREADY_SETTLED", error="duplicate"))
    else:
        errors.append(path)
        return route.abort()
    return route.fulfill(json=dict(state=state, recorded=True, players=players, logs=[]))


with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="msedge", headless=True)
    page = browser.new_page()
    page.set_default_timeout(5000)
    page.route("**/*", respond)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("dialog", lambda dialog: (alerts.append(dialog.message), dialog.dismiss()))
    page.goto("https://crl.test/game.html")
    page.wait_for_selector("#roulettePlay:enabled")
    page.select_option("#gameType", "pvpblackjack")
    for selector in ["#pvpStartButton", "#pvpStandButton"]:
        page.wait_for_selector(selector + ":enabled")
        page.eval_on_selector(selector, "button => {for(let i=0; i<12; i++) button.click()}")
    page.wait_for_function("document.querySelector('#pvpStandButton').textContent.includes('Player 2')")
    assert len(requests) == 2 and requests[-1][1]["turnId"] == "first"
    assert requests[0][1]["expectedRecorded"] is True and "expectedRecorded" not in requests[1][1]
    assert alerts[-1] == "stale"
    for game, path in [("russianroulette", "russian-roulette"), ("formulahighlow", "formula-high-low")]:
        page.select_option("#gameType", game)
        page.get_by_role("button", name="저장된 판 이어하기").click()
        page.wait_for_selector("#gameSection:enabled")
        assert requests[-1] == (f"api/{path}/current", {"participantIds": [1, 2]}), requests
        if game == "russianroulette":
            page.get_by_role("button", name="러시안 룰렛 시작").click()
            assert "진행 중" in alerts[-1]
            page.click("#russianTriggerButton")
            page.wait_for_function("document.querySelector('#russianRouletteState').textContent === 'ended'")
            assert requests[-1][1] == {"sessionId": "saved", "expectedRound": 3}
            assert page.is_disabled("#russianTriggerButton")
        else:
            assert page.locator(".formula-submission-input").count() == 2
            assert page.is_enabled("#formulaResolveButton")
    page.select_option("#gameType", "groupblackjack")
    page.fill("#amount", "7")
    page.locator(".group-blackjack-outcome-select").last.select_option("loss")
    page.click("#groupBlackjackSettleButton")
    page.wait_for_selector("#groupRetryClear:enabled")
    original = requests[-1]
    assert original[1]["expectedRecorded"] is True
    page.reload()
    page.wait_for_selector("#roulettePlay:enabled")
    page.select_option("#gameType", "groupblackjack")
    assert page.locator(".group-blackjack-amount").last.input_value() == "7"
    page.locator(".group-blackjack-amount").last.fill("8")
    page.click("#groupBlackjackSettleButton")
    assert "다릅니다" in alerts[-1]
    page.locator(".group-blackjack-amount").last.fill("7")
    page.click("#groupBlackjackSettleButton")
    page.wait_for_selector("#groupRetryClear:enabled")
    assert alerts[-1] == "setting changed"
    page.click("#groupBlackjackSettleButton")
    page.wait_for_selector("#groupRetryClear", state="hidden")
    assert requests[-3:] == [original] * 3 and alerts[-1] == "duplicate"
    assert not errors, errors
    browser.close()
    print("PASS: PvP repeated clicks and stale turns, prepaid games, expired rounds, group retry after reload")

import sys
import unittest
from pathlib import Path
from threading import Event
from unittest.mock import Mock, patch


WORKER_DIR = Path(__file__).resolve().parents[1] / "worker"
sys.path.insert(0, str(WORKER_DIR))

import integrated_worker  # noqa: E402
from bot_messages import (is_balance_reply, should_ignore_reply,  # noqa: E402
                          thread_topic)


def balance_root(**changes):
    root = {
        "is_self": True,
        "author": ["ALEA"],
        "content": "잔고 확인\n아무 대댓글이나 남겨 주세요.",
    }
    root.update(changes)
    return root


def reply_target(content="아무 말"):
    return {
        "comment_key": "comment-key",
        "slot_key": "slot:request-key",
        "is_reply": True,
        "is_self": False,
        "ambiguous": False,
        "content": content,
        "created_at": "2099-01-01T00:00:00",
        "thread_root": balance_root(),
        "author": "참가자",
    }


class BalanceCommentTest(unittest.TestCase):
    def test_balance_topic_uses_the_first_line_of_the_alea_root(self):
        self.assertEqual(thread_topic(balance_root()), "balance")
        self.assertIsNone(thread_topic(balance_root(is_self=False)))
        self.assertIsNone(thread_topic(balance_root(author=["다른 운영자"])))
        self.assertIsNone(thread_topic(balance_root(content="잔고 확인 아님")))

    def test_any_reply_text_becomes_a_balance_command(self):
        for content in (
            "안녕하세요",
            "히트",
            "@**ALEA** 틀린 명령",
            "당첨 번호: 17 결과: +1 C",
            "입력 오류: 일부러 적은 문구",
        ):
            with self.subTest(content=content):
                target = reply_target(content)
                self.assertEqual(
                    integrated_worker.parse_thread_command(target, allow_short=False),
                    {"action": "balance"},
                )

    def test_balance_reply_is_ignored_without_blocking_other_text(self):
        body = (
            "잔고 안내\n플레이어: 참가자\n"
            "잔고: Red 20 / Blue 10 / Green 2 / Yellow 4 / White 1"
        )
        mentioned = "@참가자\n" + body
        self.assertTrue(is_balance_reply(body))
        self.assertTrue(is_balance_reply(mentioned))
        self.assertTrue(should_ignore_reply(mentioned, balance_root(), author="ALEA"))
        self.assertFalse(
            should_ignore_reply(mentioned, balance_root(), author="참가자"),
            "a participant may type even the exact balance reply text",
        )
        self.assertFalse(
            should_ignore_reply("당첨 번호: 17 결과: +1 C", balance_root(), author="참가자"),
            "legacy bot-like text is still arbitrary input in the balance thread",
        )
        self.assertFalse(is_balance_reply(body.replace("White 1", "Purple 1")))

    def test_processing_is_persisted_once_for_the_comment_and_slot(self):
        target = reply_target("정말 아무 말")
        browser = Mock()
        browser.processed = set()
        state = {
            "processed": [],
            "short_cutoff": "2098-01-01T00:00:00",
            "conversion_cutoff": "2098-01-01T00:00:00",
        }
        diagnostics = set()

        with (patch.object(integrated_worker, "request_reply", return_value="잔고 안내") as request,
              patch.object(integrated_worker, "send_reply") as send,
              patch.object(integrated_worker, "write_state") as write):
            integrated_worker.process_targets(
                browser, [target], Path("unused.json"), state, Event(), diagnostics,
            )
            integrated_worker.process_targets(
                browser, [target], Path("unused.json"), state, Event(), diagnostics,
            )

        request.assert_called_once_with(target, {"action": "balance"})
        send.assert_called_once_with(browser, target, "잔고 안내")
        write.assert_called_once()
        self.assertEqual(browser.processed, {"comment-key", "slot:request-key"})
        self.assertEqual(state["processed"], ["comment-key", "slot:request-key"])


if __name__ == "__main__":
    unittest.main()

import os
import sys
import unittest
from datetime import datetime, timedelta
from http.client import IncompleteRead
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "worker"))
import integrated_worker as worker  # noqa: E402


class WorkerRecoveryTest(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "processed.json"
        self.browser = Mock(processed=set())
        self.state = worker.load_state(self.path)
        self.state["short_cutoff"] = "2020-01-01T00:00:00"
        self.target = {
            "author": "참가자", "content": "히트", "comment_key": "key", "slot_key": "slot:1",
            "created_at": datetime.now().replace(second=0, microsecond=0).isoformat(),
            "thread_root": {"author": ["ALEA"], "content": "바카라", "is_self": True},
            "is_reply": True, "is_self": False, "ambiguous": False,
        }

    def process(self, *targets):
        worker.process_targets(self.browser, targets, self.path, self.state, Event(), set())

    @patch.object(worker, "send_reply")
    @patch.object(worker, "request_reply", side_effect=[IncompleteRead(b""), "결과"])
    def test_restart_retries_only_the_original_command_and_slot(self, request, send):
        self.process(self.target)
        self.assertEqual(self.browser.processed, set())
        self.state = worker.load_state(self.path)
        self.assertEqual(set(worker.recent_pending(self.state)), {"key"})
        self.assertNotIn("참가자", self.path.read_text(encoding="utf-8"))
        self.process(dict(self.target, slot_key="slot:2"))
        self.process(dict(self.target, comment_key="different"))
        self.process(dict(self.target, thread_root=dict(self.target["thread_root"], content="블랙잭")))
        self.assertEqual(request.call_count, 1)
        self.process(self.target)
        self.process(self.target)
        self.assertEqual(request.call_args_list, [request.call_args] * 2)
        send.assert_called_once_with(self.browser, self.target, "결과")
        persisted = worker.load_state(self.path)
        self.assertEqual(persisted["pending"], {})
        self.assertEqual(set(persisted["processed"]), {"key", "slot:1"})

    @patch.object(worker, "request_reply", side_effect=TimeoutError)
    def test_old_or_malformed_pending_records_do_not_resume(self, request):
        self.process(self.target)
        entry = self.state["pending"]["key"]
        entry["created_at"] = (datetime.now() - timedelta(minutes=6)).isoformat()
        self.assertEqual(worker.recent_pending(self.state), {})
        del entry["slot"]
        worker.write_state(self.path, self.state)
        with self.assertRaisesRegex(ValueError, "정산 대기"):
            worker.load_state(self.path)

    @patch.object(worker, "request_reply", return_value="결과")
    def test_closed_page_does_not_skip_a_turn_or_repeat_a_confirmed_request(self, request):
        self.browser.target_row.side_effect = [worker.PlaywrightError("closed"), None]
        self.browser.reply_count.side_effect = worker.PlaywrightError("closed")
        self.process(self.target, dict(self.target, comment_key="next", slot_key="slot:2", content="스탠드"))
        request.assert_not_called()
        self.process(self.target)
        self.process(self.target)
        request.assert_called_once()
        self.assertIn("slot:1", worker.load_state(self.path)["processed"])
        self.browser.submit.assert_not_called()

    @patch.dict(os.environ, CRL_ENDPOINT="https://example.invalid", CRL_SECRET="fake")
    def test_malformed_json_response_is_retriable(self):
        with patch.object(worker.OPENER, "open", return_value=BytesIO(b"[]")):
            with self.assertRaisesRegex(ValueError, "통합 서버"):
                worker.request_reply(self.target, {"action": "balance"})

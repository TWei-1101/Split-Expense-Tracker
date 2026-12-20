from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import parser


def cloud(value):
    return io.BytesIO(json.dumps({"content": [
        {"type": "thinking", "text": "ignore", "thinking": "private"},
        {"type": "text", "text": json.dumps(value)},
        {"type": "text", "text": "ignore"},
    ]}).encode())


def local(value):
    return io.BytesIO(json.dumps({"choices": [{"message": {"content": json.dumps(value)}}]}).encode())


ITEM = {"name": "우유", "originalName": "우유", "amount": 100}
RECEIPT = {"items": [ITEM], "originalAmount": 100}


@patch.dict(os.environ, {"MINIMAX_API_KEY": "", "MINIMAX_API_KEY_FILE": "", "MINIMAX_MODEL": ""})
class MiniMaxTests(unittest.TestCase):
    def test_key_file_and_precedence(self):
        with tempfile.TemporaryDirectory() as tmp, redirect_stdout(io.StringIO()) as log:
            path = Path(tmp) / "key"
            path.write_text("plain-secret\n")
            os.environ["MINIMAX_API_KEY_FILE"] = str(path)
            self.assertEqual(parser._get_minimax_key(), "plain-secret")
            auth = Path(tmp) / "auth.json"
            auth.write_text(json.dumps({"minimax-coding-plan": {"key": "file-secret"},
                                        "other": {"key": "wrong"}}))
            os.environ["MINIMAX_API_KEY_FILE"] = str(auth)
            self.assertEqual(parser._get_minimax_key(), "file-secret")
            os.environ["MINIMAX_API_KEY"] = "env-secret"
            self.assertEqual(parser._get_minimax_key(), "env-secret")
            self.assertEqual(log.getvalue(), "")

    def test_invalid_file_continues_to_legacy(self):
        os.environ["MINIMAX_API_KEY_FILE"] = "auth.json"
        for bad in ("{bad", "{}", "[]", "", '{"minimax-coding-plan":{"key":null}}'):
            legacy = '{"models":{"providers":{"minimax":{"apiKey":"legacy"}}}}'
            with patch("builtins.open", side_effect=[io.StringIO(bad), io.StringIO(legacy)]):
                self.assertEqual(parser._get_minimax_key(), "legacy")

    def test_model_and_first_text_block_in_both_stages(self):
        os.environ["MINIMAX_API_KEY"] = "fake-secret"
        for override, expected in (("", "MiniMax-M2.5"), ("MiniMax-M4", "MiniMax-M4")):
            os.environ["MINIMAX_MODEL"] = override
            with patch("urllib.request.urlopen", side_effect=[cloud(RECEIPT), cloud(["牛奶"])]) as api:
                result = parser.extract_structured_receipt("우유")
                self.assertEqual(result["items"][0]["name"], "牛奶")
                self.assertEqual([json.loads(c.args[0].data)["model"] for c in api.call_args_list],
                                 [expected, expected])

    def test_http_error_logs_only_status_and_keeps_credentials_off_local_requests(self):
        os.environ["MINIMAX_API_KEY"] = "fake-secret"
        for operation, code in (("extract", 404), ("translate", 503)):
            failure = HTTPError("https://example.invalid", code, "fake-secret", {}, io.BytesIO(b"private"))
            responses = ([failure, local(RECEIPT)] if operation == "extract" else [cloud(RECEIPT), failure])
            with redirect_stdout(io.StringIO()) as log, patch("urllib.request.urlopen",
                    side_effect=responses + [local(["牛奶"])]) as api:
                result = parser.extract_structured_receipt("우유")
                self.assertEqual(result["items"][0]["name"], "牛奶")
                self.assertEqual(log.getvalue().splitlines(), [f"MiniMax {operation} HTTP {code}, using local model"])
                for call in api.call_args_list[1 if operation == "extract" else 2:]:
                    req = call.args[0]
                    self.assertEqual(req.host, "127.0.0.1:8000")
                    self.assertFalse(req.has_header("X-api-key"))
                    self.assertNotIn(b"fake-secret", req.data)

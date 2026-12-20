from contextlib import redirect_stdout
from http.client import HTTPConnection
from http.server import HTTPServer
import io
import json
import os
from pathlib import Path
import sys
import threading
import unittest
from unittest.mock import mock_open, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import parser
import server


def reply(payload, local=False):
    text = json.dumps(payload)
    body = {"choices": [{"message": {"content": text}}]} if local else {"content": [{"type": "text", "text": text}]}
    return io.BytesIO(json.dumps(body).encode())


class ModelTests(unittest.TestCase):
    @patch.dict(os.environ, {"MINIMAX_API_KEY": "  ", "MINIMAX_API_KEY_FILE": ""})
    def test_legacy_key_and_local_startup(self):
        config = {"models": {"providers": {"minimax": {"apiKey": "legacy-secret"}}}}
        with patch("builtins.open", mock_open(read_data=json.dumps(config))):
            self.assertEqual(parser._get_minimax_key(), "legacy-secret")
        log = io.StringIO()
        with patch("builtins.open", side_effect=FileNotFoundError), redirect_stdout(log), \
                patch("server.ThreadingHTTPServer"), patch("server.make_handler"), \
                patch("urllib.request.urlopen", return_value=reply({"currency": "KRW"}, True)) as api:
            server.main()
            self.assertEqual(parser.extract_structured_receipt("private")["currency"], "KRW")
            self.assertEqual(api.call_args.args[0].host, "127.0.0.1:8000")
        self.assertEqual(log.getvalue().splitlines(), ["MiniMax key not configured, using local model"])

    @patch.dict(os.environ, {"MINIMAX_API_KEY": "env-secret", "MINIMAX_MODEL": ""})
    def test_request_timing_and_env_key(self):
        handler = server.make_handler(token_verifier=lambda _: {"uid": "private-user"})
        document = {"text": "private-shop\n합계 100원", "engine": "apple-vision", "lines": []}
        item = {"name": "우유", "originalName": "우유", "amount": 100}
        log = io.StringIO()
        with HTTPServer(("127.0.0.1", 0), handler) as httpd, redirect_stdout(log), \
                patch("server._decode_image"), patch("server.extract_text_apple_vision", return_value=document), \
                patch("urllib.request.urlopen", side_effect=[reply({"items": [item]}), reply(["牛奶"])]) as api:
            thread = threading.Thread(target=httpd.handle_request)
            thread.start()
            client = HTTPConnection("127.0.0.1", httpd.server_port, timeout=5)
            client.request("POST", "/v1/receipts:parse", b"private-image", {
                "Content-Type": "image/jpeg", "Authorization": "Bearer private-token",
                "Origin": "https://expense.771101.xyz"})
            result = json.load(client.getresponse())
            client.close()
            thread.join(5)
            self.assertEqual(result["items"][0]["name"], "牛奶")
            for call in api.call_args_list:
                self.assertEqual(call.args[0].host, "api.minimax.io")
                self.assertEqual(call.args[0].get_header("X-api-key"), "env-secret")
        lines = log.getvalue().splitlines()
        self.assertEqual(len(lines), 1)
        self.assertNotRegex(lines[0], "private|secret|우유|牛奶")
        record = json.loads(lines[0].removeprefix("ocr_timing "))
        self.assertEqual(record["status"], 200)
        for stage in ("decode", "vision", "rapidocr", "extract", "translate", "total"):
            self.assertGreaterEqual(record[stage + "_ms"], 0)
        for stage in ("extract", "translate"):
            self.assertEqual(record[stage + "_models"], ["MiniMax-M2.5"])

    @patch.dict(os.environ, {"MINIMAX_API_KEY": "env-secret", "MINIMAX_MODEL": ""})
    def test_model_failure_does_not_log_exception_contents(self):
        log = io.StringIO()
        with redirect_stdout(log), patch("urllib.request.urlopen", side_effect=[
                RuntimeError("env-secret"), reply({"currency": "USD"}, True)]), server.request_timing():
            self.assertEqual(parser.extract_structured_receipt("private")["currency"], "USD")
        self.assertNotRegex(log.getvalue(), "secret|private")
        record = json.loads(log.getvalue().removeprefix("ocr_timing "))
        self.assertEqual(len(record["extract_models"]), 2)

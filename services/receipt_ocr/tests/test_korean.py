import io
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from parser import parse_receipt_text
from server import parse_document, extract_text


def response(data):
    return io.BytesIO(json.dumps({"content": [{"type": "text", "text": json.dumps(data)}]}).encode())


class KoreanReceiptTests(unittest.TestCase):
    def test_won_markers(self):
        for text in ("₩12,000", "￦12,000", "12,000원", "KRW 12000", "서울 합계 12000"):
            with self.subTest(text=text):
                result = parse_receipt_text(text)
                self.assertEqual(result["currency"], "KRW")
                self.assertEqual(result["originalAmount"], 12000)

    def test_labels_and_fees(self):
        for label in ("합계", "총액", "결제금액", "받을금액", "판매금액", "합 계\n"):
            text = f"{label} 12,000원\n부가세 합계 1,090원\n봉사료 300원"
            self.assertEqual(parse_receipt_text(text)["originalAmount"], 12000)
        for label in ("부가세", "VAT", "봉사료"):
            self.assertIsNone(parse_receipt_text(f"{label} 합계 ₩900")["originalAmount"])

    def test_dates(self):
        for date in ("2026-12-20", "2026.12.20", "26/12/20", "2026년 12월 20일"):
            self.assertEqual(parse_receipt_text(date + " 13:25")["occurredAt"], "2026-12-20T13:25")

    def test_currency_precedence(self):
        for text, ai, expected in (("TOTAL 20", "hkd", "HKD"), ("TOTAL 20", "BTC", "TWD"),
                                   ("NT$20", "KRW", "TWD"), ("¥20", "KRW", "JPY"),
                                   ("20원", "USD", "KRW")):
            with patch("parser.extract_structured_receipt", return_value={"currency": ai}):
                self.assertEqual(parse_receipt_text(text, True)["currency"], expected)

    @patch("parser._get_minimax_key", return_value="test")
    def test_name_only_translation(self, key):
        item = {"originalName": "우유 2L", "name": "우유 2L", "quantity": 2, "amount": 6000}
        for reply in (["牛奶 2L", "首爾"], ["牛奶 3L", "首爾"], [], TimeoutError()):
            with patch("urllib.request.urlopen", side_effect=[
                response({"items": [item]}), reply if isinstance(reply, Exception) else response(reply)
            ]) as api:
                result = parse_receipt_text("서울\n합계 6,000원", True)
                self.assertIn("KRW", json.loads(api.call_args_list[0].args[0].data)["messages"][0]["content"])
                success = reply == ["牛奶 2L", "首爾"]
                self.assertEqual(result["items"], [{**item, "name": "牛奶 2L" if success else "우유 2L"}])
                self.assertEqual(bool(result.get("needsReview")), not success)
                self.assertEqual(bool(result.get("warnings")), not success)

    @patch("parser.extract_structured_receipt", return_value={})
    @patch("server.extract_text_apple_vision", return_value=None)
    @patch("server._rapid_engine", None)
    def test_rapidocr_warning(self, vision, model):
        rapid = Mock()
        with patch.dict(sys.modules, {"rapidocr_onnxruntime": rapid}):
            for text in ("₩", "원", "KRW", "JPY"):
                rapid.RapidOCR.return_value.return_value = ([[[(0, 0), (10, 10)], text, 1.0]], None)
                result = parse_document(extract_text("unused.png"))
                self.assertEqual(any("RapidOCR" in w for w in result["warnings"]), text != "JPY")
                if text != "JPY":
                    self.assertTrue(result["needsReview"])

import io
import json
import sys
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from server import parse_document


class TaxFreeFormTests(unittest.TestCase):
    def setUp(self):
        path = Path(__file__).parent / "fixtures" / "kr-uniqlo-taxfree.json"
        self.document = json.loads(path.read_text())

    @patch("parser._get_minimax_key", return_value="test")
    @patch("parser._model_text", return_value='["衣物", "UNIQLO 釜山三井塔店"]')
    def test_vision_form_with_private_rows(self, model, key):
        lines = self.document["lines"]

        def row(text):
            return {"text": text, "boxes": [{"text": text, "x": .1, "y": .2, "w": .2, "h": .01}]}

        lines[2:2] = [row(text) for text in (
            "단말기 ID 91827", "구매일련번호", "99-12345-67890", "TEL: 010-555-0123",
            "카드번호 9999-XXXX-1234", "승인번호 923456")]
        lines.extend(row(text) for text in ("구매자 CUSTOMER", "여권 Passport", "XX7654321",
                                            "성명 Full Name", "TEST PERSON", "가상인물"))
        self.document["text"] = "\n".join(line["text"] for line in lines)
        log = io.StringIO()
        with redirect_stdout(log), redirect_stderr(log):
            result = parse_document(self.document)
        self.assertEqual(result["description"], "UNIQLO 釜山三井塔店")
        self.assertEqual(result["originalDescription"], "UNIQLO 부산 삼정타워점")
        self.assertEqual(result["occurredAt"], "2026-12-22T15:10")
        self.assertEqual(result["currency"], "KRW")
        self.assertEqual(result["originalAmount"], 37800)
        self.assertEqual(result["discount"], 2000)
        self.assertEqual(result["receiptDiscounts"], [{"label": "即時退稅", "amount": 2000}])
        self.assertEqual(result["items"], [
            {"name": "衣物", "originalName": "의류", "quantity": 2, "amount": 39800}])
        self.assertIn("의류", result["ocr"]["text"])
        self.assertFalse(result["needsReview"])
        model.assert_called_once()
        self.assertEqual(model.call_args.args[1], "translate")
        output = json.dumps(result, ensure_ascii=False) + str(model.call_args_list) + log.getvalue()
        for private in ("91827", "99-12345-67890", "010-555-0123", "9999-XXXX-1234", "923456",
                        "XX7654321", "TEST PERSON", "가상인물", "GLOBAL TAXFREE"):
            self.assertNotIn(private, output)

    @patch("parser._model_text")
    def test_inconsistent_amounts_do_not_fall_back_to_vat_or_model(self, model):
        for old in ("37,800", "2,000", "39,800"):
            with self.subTest(old=old):
                document = json.loads(json.dumps(self.document).replace(old, "3,618"))
                result = parse_document(document)
                self.assertIsNone(result["originalAmount"])
                self.assertNotIn("discount", result)
                self.assertTrue(result["needsReview"])
        model.assert_not_called()

    @patch("parser.translate_japanese_items", return_value=["衣物", "鞋子", "釜山店"])
    def test_korean_labels_and_multiple_items(self, translate):
        result = parse_document("GLOBAL TAXFREE\n판매자\n부산점\n상품명\n의류 2 20,000\n신발 1 19,800\n"
                                "판매가격 39,800\n부가세 3,618\n즉시환급 2,000\n결제금액 37,800\n"
                                "Full Name\nTEST PERSON\n여권\nXX7654321")
        self.assertEqual(result["originalAmount"], 37800)
        self.assertEqual(result["discount"], 2000)
        self.assertEqual(len(result["items"]), 2)
        self.assertEqual(result["description"], "釜山店")
        self.assertNotIn("TEST PERSON", str(translate.call_args))

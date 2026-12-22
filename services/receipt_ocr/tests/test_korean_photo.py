"""Regression based on Vision boxes only. Payment and contact rows removed."""
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from korean_table import verified_table
from parser import parse_receipt_text
from server import parse_document


class KoreanPhotoTests(unittest.TestCase):
    def setUp(self):
        path = Path(__file__).parent / "fixtures" / "kr-pharmacy.json"
        self.document = json.loads(path.read_text())

    @patch("parser._get_minimax_key", return_value="test")
    @patch("parser._model_text", return_value='["植物性褪黑素軟糖","OOTD 星形痘痘貼","OOTD 星形痘痘貼 [裸米色]","進階唇部精華","Better Me 藥局"]')
    def test_skewed_table(self, model, key):
        before = json.dumps(self.document)
        fields = parse_document(self.document)
        self.assertEqual(json.dumps(self.document), before)
        self.assertEqual(fields["description"], "Better Me 藥局")
        self.assertEqual(fields["originalDescription"], "베러미약국")
        self.assertEqual(fields["category"], "other")
        self.assertEqual(fields["occurredAt"], "2026-12-21T13:20")
        self.assertEqual(fields["currency"], "KRW")
        self.assertEqual(fields["originalAmount"], 79600)
        self.assertEqual(fields["discount"], 5000)
        self.assertEqual(fields["receiptDiscounts"], [{"label": "即時退稅", "amount": 5000}])
        self.assertEqual([(i["quantity"], i["amount"]) for i in fields["items"]],
                         [(1, 21000), (3, 35700), (1, 11900), (1, 16000)])
        self.assertEqual([i["originalName"] for i in fields["items"]], [
            "식물성 멜라토닌 함유 멜라메이트 구미", "OOTD 스타스팟패치",
            "오오티디 수타수팟패치 누드베이지", "닥터리쥬올 어드밴스드 립세럼"])
        for item in fields["items"]:
            self.assertRegex(item["name"], "[一-龥]")
            self.assertNotRegex(item["name"], "[가-힣]")
        self.assertEqual(len(fields["warnings"]), 1)
        self.assertIn("信心偏低", fields["warnings"][0])
        model.assert_called_once()
        self.assertEqual(model.call_args.args[1], "translate")
        self.assertNotIn("가맹점명", model.call_args.args[0])

    @patch("parser._get_minimax_key", return_value="test")
    @patch("parser._model_text", side_effect=TimeoutError)
    def test_translation_failure_preserves_verified_amounts(self, model, key):
        fields = parse_document(self.document)
        self.assertEqual(fields["originalAmount"], 79600)
        self.assertEqual(len(fields["items"]), 4)
        self.assertTrue(all(i["name"] == i["originalName"] for i in fields["items"]))
        self.assertTrue(any("翻譯" in warning for warning in fields["warnings"]))

    def test_reject_inconsistent_evidence(self):
        for source in ("7,236원", "- 5,0002", "35, 700", "3", "79.6002"):
            with self.subTest(source=source):
                box = next(b for line in self.document["lines"] for b in line["boxes"] if b["text"] == source)
                box["text"] = "999"
                self.assertIsNone(verified_table(self.document))
                box["text"] = source

    def test_discount_label_and_changed_prices(self):
        changes = {"즉시환급 :": "할인 :", "- 5,0002": "- 4,000원",
                   "72, 364원": "73,364원", "79.6002": "80.600원"}
        for line in self.document["lines"]:
            for box in line["boxes"]:
                box["text"] = changes.get(box["text"], box["text"])
        self.assertEqual(verified_table(self.document)["originalAmount"], 80600)

    def test_grouped_prices_only(self):
        for text, amount in (("합계 79.6002", 79600), ("합계 21.000", 21000),
                             ("합계 35, 700원", 35700), ("합계 79602", 79602),
                             ("TOTAL USD 79.62", 79.62)):
            self.assertEqual(parse_receipt_text(text)["originalAmount"], amount)

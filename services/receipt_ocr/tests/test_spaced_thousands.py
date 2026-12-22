import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from korean_table import _price
from parser import TOTAL_CONFLICT_WARNING, _amount, parse_receipt_text
from server import parse_document


class SpacedThousandsTests(unittest.TestCase):
    def test_money_formats(self):
        for amount in ("6. 200", "6, 200", "6.200", "6,200", "6． 200", "6， 200", "6.\u00a0200"):
            with self.subTest(amount=amount):
                self.assertEqual(_amount(f"합계금액 {amount}원"), 6200)
                self.assertEqual(_price(amount), 6200)
                self.assertEqual(parse_receipt_text(f"合計 {amount}円")["originalAmount"], 6200)
        self.assertEqual(_amount("USD 6.20"), 6.2)
        self.assertEqual(_amount("USD 1. 234.50"), 1234.5)
        self.assertEqual(_amount("KRW 1. 234. 567"), 1234567)

    def test_baskin_original_fixture_and_ocr_variants(self):
        path = Path(__file__).parent / "fixtures" / "kr-baskin.json"
        original = json.loads(path.read_text())
        for total, received in (("6, 200", "6. 200"), ("6. 200", "6,200"), ("6. 200", "6. 200")):
            with self.subTest(total=total, received=received):
                document = json.loads(json.dumps(original, ensure_ascii=False)
                                      .replace("합계금액 6, 200", f"합계금액 {total}")
                                      .replace("받은금액 6. 200", f"받은금액 {received}"))
                rules = parse_receipt_text(document["text"])
                self.assertEqual(rules["originalAmount"], 6200)
                self.assertNotIn(TOTAL_CONFLICT_WARNING, rules.get("warnings", []))
                with patch("parser.extract_structured_receipt", return_value={
                    "items": [{"name": "雙球冰淇淋", "originalName": "와플더블주니어", "amount": 6200, "quantity": 1}],
                    "originalAmount": 200,
                }):
                    fields = parse_document(document)
                self.assertEqual(fields["originalAmount"], 6200)
                self.assertEqual(fields["currency"], "KRW")
                self.assertEqual(fields["occurredAt"], "2026-12-22T17:27")
                self.assertFalse(any("總額" in warning for warning in fields["warnings"]))

    def test_total_below_tax_is_rejected_and_tax_sum_can_verify_amount(self):
        self.assertIsNone(parse_receipt_text("부가세 564\n합계금액 200")["originalAmount"])
        for total_rows in ("합계금액 200", "합계금액 200\n받은금액 6,200"):
            fields = parse_receipt_text(f"과세금액 5,636\n부가세 564\n{total_rows}")
            self.assertEqual(fields["originalAmount"], 6200)
            self.assertNotIn(TOTAL_CONFLICT_WARNING, fields.get("warnings", []))

    def test_total_below_item_is_rejected_even_without_vat(self):
        text = "제품명 수량 금액\n아이스크림 1 6,200\n합계금액 500\n받은금액 6,200"
        self.assertEqual(parse_receipt_text(text)["originalAmount"], 6200)
        self.assertNotIn(TOTAL_CONFLICT_WARNING, parse_receipt_text(text).get("warnings", []))
        with patch("parser.extract_structured_receipt", return_value={
            "items": [{"name": "冰淇淋", "amount": 6200}], "originalAmount": 500, "discount": 5700,
        }):
            fields = parse_receipt_text("합계금액 500\n결제금액 6,200", extract_items=True)
            self.assertEqual(fields["originalAmount"], 6200)
            self.assertFalse(any("總額" in warning for warning in fields["warnings"]))

    def test_corroboration_wins_over_plausible_but_uncorroborated_total(self):
        text = "과세금액 5,636\n부가세 564\n합계금액 5,900\n결제금액 6,200"
        self.assertEqual(parse_receipt_text(text)["originalAmount"], 6200)
        with patch("parser.extract_structured_receipt", return_value={
            "items": [{"name": "冰淇淋", "amount": 3600}, {"name": "鬆餅", "amount": 2600}],
        }):
            fields = parse_receipt_text("합계금액 5,900\n결제금액 6,200", extract_items=True)
        self.assertEqual(fields["originalAmount"], 6200)
        self.assertIn(TOTAL_CONFLICT_WARNING, fields["warnings"])

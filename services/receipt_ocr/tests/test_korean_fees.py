import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from parser import parse_receipt_text


class KoreanFeeTests(unittest.TestCase):
    def test_split_fee_is_never_a_price_candidate(self):
        for label in ("부가세", "부가가치세", "봉사료", "VAT", "부가세(VAT) 10%"):
            for price in ("1,090원", "₩1,090", "¥1,090", "1,090円"):
                with self.subTest(label=label, price=price):
                    fee = f"{label}\n{price}"
                    self.assertIsNone(parse_receipt_text(fee)["originalAmount"])
                    self.assertEqual(parse_receipt_text(f"합계\n{fee}\n1,900원")["originalAmount"], 1900)
                    self.assertEqual(parse_receipt_text(f"{fee}\n합계 1,900원")["originalAmount"], 1900)

    def test_total_precedence(self):
        items = [{"name": "湯麵", "amount": 6000}, {"name": "海苔捲", "amount": 3000}]
        for text, ai, expected in (
            ("부가세\n1,090원", 9090, 9090),
            ("국수 6,000원\n봉사료\n90원", "9,090", 9090),
            ("합계 9,090원", 9000, 9090),
            ("결제금액\n9,090원", 9000, 9090),
            ("부가세\n1,090원", "NaN", 9000),
        ):
            with self.subTest(text=text, ai=ai), patch("parser.extract_structured_receipt",
                    return_value={"items": items, "originalAmount": ai}):
                result = parse_receipt_text("서울국수\n" + text, extract_items=True)
                self.assertEqual(result["originalAmount"], expected)

    def test_store_name_without_model(self):
        for prefix in ("", "영수증\n", "봉사료\n", "부가세(VAT) 1,090원\n"):
            result = parse_receipt_text(prefix + "서울식당\n합계 9,090원\n부가세(VAT) 1,090원")
            self.assertEqual(result["description"], "서울식당")
        self.assertIsNone(parse_receipt_text("부가세(VAT) 1,090원")["description"])

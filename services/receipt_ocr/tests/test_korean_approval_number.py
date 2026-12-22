import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from parser import TOTAL_CONFLICT_WARNING, _total_with_source, parse_receipt_text
from receipt_discounts import printed_receipt_discount


class KoreanApprovalNumberTests(unittest.TestCase):
    def test_receipt_with_three_approval_number_layouts(self):
        for rows in (
            "[ 카드/승인번호 ] 47460940 00013874\n[ 결제금액 ] 15,300",
            "[ 카드/승인번호 ] 47460940\n00013874\n[ 결제금액 ] 15,300",
            "[ 카드/승인번호 ] 47460940\n[ 결제금액 00013874\n15, 300",
        ):
            with self.subTest(rows=rows):
                # Omit other totals to ensure each layout works by itself.
                lines = ["서울식당", *rows.splitlines()]
                self.assertEqual(_total_with_source(lines), (15300, True))
                self.assertEqual(parse_receipt_text("\n".join(lines))["currency"], "KRW")

    def test_number_only_metadata_is_excluded_from_total_lookup(self):
        for label in ("승인 번호", "카드번호", "카드 / 승인"):
            with self.subTest(label=label):
                lines = ["합계금액", label, "13874", "15,300원"]
                self.assertEqual(_total_with_source(lines), (15300, True))
                self.assertEqual(_total_with_source(lines[:3]), (None, False))
                # A label and identifier merged by OCR must also be excluded.
                self.assertEqual(_total_with_source([f"결제금액 {label} 13874"]), (None, False))

    def test_two_wrapped_card_fields_are_not_total_candidates(self):
        lines = ["합계금액", "카드/승인번호", "47460940", "13874", "15,300원"]
        self.assertEqual(_total_with_source(lines), (15300, True))

    def test_padded_number_is_not_a_total(self):
        for identifier in ("00013874", "00,013", "０００１３８７４"):
            with self.subTest(identifier=identifier):
                self.assertEqual(_total_with_source([f"결제금액 {identifier}"]), (None, False))

    def test_preferred_label_and_majority_report_disagreement(self):
        for text in (
            "합계금액 15,300\n결제금액 13,874",
            "받을금액 15,300\n받은금액 15,300\n신용카드 15,300\n결제금액 13,874",
        ):
            with self.subTest(text=text), patch("parser.extract_structured_receipt",
                    return_value={"items": [{"name": "漢堡", "amount": 8300}, {"name": "薯條", "amount": 7000}],
                                  "originalAmount": 15300}):
                fields = parse_receipt_text(text, extract_items=True)
                self.assertEqual(fields["originalAmount"], 15300)
                self.assertIn(TOTAL_CONFLICT_WARNING, fields["warnings"])
                self.assertTrue(fields["needsReview"])

    def test_unresolved_conflict_leaves_amount_empty(self):
        text = "총액 15,300\n결제금액 13,874"
        fields = parse_receipt_text(text)
        self.assertIsNone(fields["originalAmount"])
        self.assertEqual(fields["warnings"], [TOTAL_CONFLICT_WARNING])
        self.assertTrue(fields["needsReview"])
        with patch("parser.extract_structured_receipt", return_value={"originalAmount": 13874}):
            self.assertIsNone(parse_receipt_text(text, extract_items=True)["originalAmount"])

    def test_card_metadata_is_not_a_receipt_discount(self):
        self.assertIsNone(printed_receipt_discount("전체 할인 카드번호 -13874"))
        self.assertEqual(printed_receipt_discount("전체 할인 -2,500원"), 2500)

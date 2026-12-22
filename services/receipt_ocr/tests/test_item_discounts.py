import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from korean_table import verified_emart_table
from parser import parse_receipt_text
from server import parse_document


class ItemDiscountTests(unittest.TestCase):
    def test_emart_sample(self):
        fixture = Path(__file__).parent / "fixtures" / "kr-emart24.json"
        document = json.loads(fixture.read_text())
        with patch("parser._get_minimax_key", return_value="test"), patch(
            "parser._model_text", return_value='["YOZM) 藍莓希臘優格13", "可口可樂) 零卡檸檬萊姆可樂50","emart24 西面Urban Stay店"]'
        ) as model:
            result = parse_document(document)
        self.assertEqual(result["originalAmount"], 7500)
        self.assertEqual(result["currency"], "KRW")
        self.assertEqual(result["occurredAt"], "2026-12-21T21:29")
        self.assertEqual(result["description"], "emart24 西面Urban Stay店")
        self.assertEqual(result["originalDescription"], "이마트24 R서면어반스테이점")
        self.assertEqual([(i["amount"], i["quantity"]) for i in result["items"]], [(4900, 1), (2600, 2)])
        self.assertEqual(result["items"][1]["grossAmount"], 5200)
        self.assertEqual(result["items"][1]["discounts"], [{"label": "買一送一 (1+1)", "amount": 2600}])
        self.assertIn("可樂", result["items"][1]["name"])
        self.assertNotIn("discount", result)
        self.assertNotIn("receiptDiscounts", result)
        self.assertFalse(any("總額" in warning for warning in result["warnings"]))
        self.assertEqual(model.call_args.args[1], "translate")

        # Ambiguous OCR evidence must fall through to structured extraction.
        payment = next(line for line in document["lines"] if line["text"].startswith("결제금액"))
        payment["text"] = "결제금액 7,600"
        self.assertIsNone(verified_emart_table(document))

    def parse_mock(self, text, payload):
        with patch("parser._get_minimax_key", return_value=None), patch(
            "parser._model_text", return_value=json.dumps(payload)
        ):
            return parse_receipt_text(text, extract_items=True)

    def test_printed_item_discounts_attach_once(self):
        for label in ("値引", "折扣", "할인", "増量"):
            with self.subTest(label=label):
                result = self.parse_mock(
                    f"SHOP\nCOLA 5,200\n{label} -2,600\nWATER 100\n合計 2,700",
                    {"items": [{"name": "COLA", "originalName": "COLA", "amount": 5200},
                               {"name": "WATER", "originalName": "WATER", "amount": 100}],
                     "originalAmount": 2700, "discount": 2600},
                )
                self.assertEqual(result["items"][0]["amount"], 2600)
                self.assertEqual(result["items"][0]["grossAmount"], 5200)
                self.assertEqual(result["items"][0]["discounts"][0]["amount"], 2600)
                self.assertNotIn("discount", result)
                self.assertFalse(result["warnings"])

    def test_bare_discount_before_total_keeps_receipt_scope(self):
        fields = self.parse_mock("SHOP\nCOLA 5,200\n할인 -2,600\n합계 2,600원", {
            "items": [{"name": "COLA", "originalName": "COLA", "amount": 5200}],
        })
        self.assertEqual(fields["discount"], 2600)
        self.assertEqual(fields["receiptDiscounts"], [{"label": "折扣", "amount": 2600}])
        self.assertNotIn("discounts", fields["items"][0])
        self.assertFalse(fields["warnings"])

    def test_structured_discounts_and_receipt_discount(self):
        fields = self.parse_mock("SHOP\n合計 2,500", {
            "items": [{"name": "COLA", "originalName": "COLA", "amount": 2600,
                       "grossAmount": 5200, "discounts": [{"label": "행사 1+1", "amount": 2600}]}],
            "discount": 2700,
        })
        self.assertEqual(fields["discount"], 100)
        self.assertEqual(fields["items"][0]["discounts"], [{"label": "買一送一 (1+1)", "amount": 2600}])
        self.assertFalse(fields["warnings"])

    def test_invalid_discount_metadata_does_not_change_amount(self):
        fields = self.parse_mock("SHOP\n合計 2,600", {
            "items": [{"name": "COLA", "originalName": "COLA", "amount": 2600,
                       "grossAmount": 5200, "discounts": [{"label": "優惠", "amount": 2500}]}],
        })
        self.assertEqual(fields["items"], [{"name": "COLA", "originalName": "COLA",
                                            "amount": 2600, "quantity": 1}])

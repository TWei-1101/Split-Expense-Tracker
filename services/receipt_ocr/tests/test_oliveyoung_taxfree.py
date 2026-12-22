import io
import json
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from korean_refund import immediate_refund
from parser import parse_receipt_text
from receipt_quality import build_document
from server import parse_document


class OliveYoungTests(unittest.TestCase):
    def setUp(self):
        path = Path(__file__).parent / "fixtures" / "kr-oliveyoung.json"
        self.document = json.loads(path.read_text())

    @patch("parser._get_minimax_key", return_value="test")
    @patch("parser._model_text", return_value='["Aestura Atobarrier 365 乳霜","Medicube PDRN 粉紅胜肽","購物袋","Olive Young 西面Town店"]')
    def test_two_slips_and_privacy(self, model, key):
        # Add synthetic identifiers to the tax form at runtime.
        boxes = [box for line in self.document["lines"] for box in line["boxes"]]
        for i, text in enumerate(("Passport No.", "XX1234567", "TEST PERSON")):
            boxes.append({"text": text, "x": 0.1, "y": 0.32 + i * 0.02,
                          "w": 0.25, "h": 0.01, "confidence": 1})
        document = build_document(boxes, "apple-vision")
        log = io.StringIO()
        with redirect_stdout(log), redirect_stderr(log):
            result = parse_document(document)
        self.assertEqual(result["originalAmount"], 66800)
        self.assertEqual(result["discount"], 3000)
        self.assertEqual(result["receiptDiscounts"], [{"label": "即時退稅", "amount": 3000}])
        self.assertEqual(result["description"], "Olive Young 西面Town店")
        self.assertEqual(result["originalDescription"], "올리브영 서면 타운")
        self.assertEqual(result["currency"], "KRW")
        self.assertEqual(result["occurredAt"], "2026-12-20T20:57")
        self.assertEqual(result["items"], [
            {"name": "Aestura Atobarrier 365 乳霜", "originalName": "에스트라 아토베리어365 크림",
             "amount": 44500, "quantity": 1, "grossAmount": 59400,
             "discounts": [{"label": "特價優惠", "amount": 14900}]},
            {"name": "Medicube PDRN 粉紅胜肽", "originalName": "메디큐브 PDRN 핑크 펩타이드",
             "amount": 25200, "quantity": 1, "grossAmount": 50000,
             "discounts": [{"label": "特價優惠", "amount": 24400}, {"label": "折價券", "amount": 400}]},
            {"name": "購物袋", "originalName": "쇼핑백", "amount": 100, "quantity": 1},
        ])
        self.assertFalse(any("總額" in warning for warning in result["warnings"]))
        sent_and_returned = json.dumps(result) + str(model.call_args) + log.getvalue()
        for text in ("Passport", "XX1234567", "TEST PERSON", "GLOBAL TAXFREE"):
            self.assertNotIn(text, sent_and_returned)
        self.assertEqual(model.call_args.args[1], "translate")
        self.assertTrue(all(box["x"] > 0.5 for line in result["ocr"]["lines"] for box in line["boxes"]))

    @patch("server.parse_receipt_text", wraps=parse_receipt_text)
    def test_unseparated_tax_form_is_not_extracted(self, parser):
        result = parse_document("GLOBAL TAXFREE\nPassport\nXX1234567\nTEST PERSON\nImmediate Tax Refund 3000")
        self.assertTrue(result["needsReview"])
        self.assertIsNone(result["originalAmount"])
        self.assertNotIn("XX1234567", json.dumps(result))
        parser.assert_called_once_with("", extract_items=False, verified=None)

    def test_missing_sales_column_fails_closed(self):
        boxes = [{"text": text, "x": x, "y": y, "w": 0.12, "h": 0.01} for text, x, y in [
            ("GLOBAL TAXFREE", 0.1, 0.1),
            ("Passport", 0.05, 0.3),
            ("TEST PERSON", 0.56, 0.4),
            ("상품명", 0.55, 0.2),
        ]]
        with patch("parser._model_text") as model:
            result = parse_document(build_document(boxes, "apple-vision"))
        self.assertTrue(result["needsReview"])
        self.assertEqual(result["ocr"]["lines"], [])
        model.assert_not_called()

    def test_coupon_appends_to_existing_sale_discount(self):
        text = "서울식당\n메디큐브 크림 25,600\n400원 할인쿠폰 -400\n결제금액 25,200"
        raw = json.dumps({
            "originalAmount": 25200, "description": "서울식당", "translatedDescription": "首爾食堂",
            "items": [{"name": "Medicube 乳霜", "originalName": "메디큐브 크림", "amount": 25600,
                       "grossAmount": 50000, "discounts": [{"label": "매가행사", "amount": 24400}]}],
        })
        with patch("parser._get_minimax_key", return_value="test"), patch("parser._model_text", return_value=raw):
            fields = parse_receipt_text(text, extract_items=True)
        item = fields["items"][0]
        self.assertEqual(item["amount"], 25200)
        self.assertEqual(item["grossAmount"], 50000)
        self.assertEqual(item["discounts"], [
            {"label": "特價優惠", "amount": 24400}, {"label": "折價券", "amount": 400},
        ])
        self.assertFalse(fields["warnings"])

    def test_requires_consistent_tender_and_deduplicates_refund(self):
        for tender, refund in (("LINE PAY", "택스리펀드"), ("승인금액", "즉시환급"),
                               ("카드", "Immediate Tax Refund")):
            with self.subTest(tender=tender):
                text = f"서울식당\n결제금액 69,800\n{refund} -3,000\n{refund} 3,000\n{tender} 66,800"
                self.assertEqual(immediate_refund(text), {"bill": 69800, "originalAmount": 66800, "discount": 3000})
                self.assertIsNone(immediate_refund(text.replace("66,800", "66,700")))
                self.assertIsNone(immediate_refund(text.replace("-3,000", "-4,000")))

    def test_card_approval_numbers_cannot_verify_a_refund(self):
        bill = "결제금액 15,000\n즉시환급 1,126\n"
        for tender in (
            "승인번호\n00013874\n카드",
            "승인번호\n13874\n카드",
            "카드 번호\n13874\n승인금액",
            "카드/승인번호\n47460940\n13874\n카드",
            "승인금액 00013874",
            "승인금액 ０００１３８７４",
            "카드\n00013874",
        ):
            with self.subTest(tender=tender):
                self.assertIsNone(immediate_refund(bill + tender))
                self.assertEqual(parse_receipt_text(bill + tender)["originalAmount"], 15000)

    def test_explicit_approval_amount_can_verify_a_refund(self):
        text = ("결제금액 15,000\n즉시환급 1,126\n승인번호\n00013874\n"
                "승인금액\n13,874")
        self.assertEqual(immediate_refund(text), {
            "bill": 15000, "originalAmount": 13874, "discount": 1126,
        })

    def test_model_reports_pre_refund_bill(self):
        text = "서울식당\n결제금액 69,800\n즉시환급 3,000\n카드 66,800"
        with patch("parser.extract_structured_receipt", return_value={
            "originalAmount": 69800, "description": "서울식당", "translatedDescription": "首爾食堂", "items": [{"name": "晚餐", "amount": 69800}],
        }):
            fields = parse_receipt_text(text, extract_items=True)
        self.assertEqual(fields["originalAmount"], 66800)
        self.assertEqual(fields["discount"], 3000)
        self.assertFalse(fields["warnings"])

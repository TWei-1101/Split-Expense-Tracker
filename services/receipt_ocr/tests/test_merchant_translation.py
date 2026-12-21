import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from parser import parse_receipt_text


class MerchantTranslationTests(unittest.TestCase):
    @patch("parser._get_minimax_key", return_value="test")
    def test_korean_restaurant_and_items_share_one_translation_call(self, key):
        original = "청춘소곱창"
        extracted = {
            "description": original,
            "items": [{"name": "소곱창 2인", "originalName": "소곱창 2인", "amount": 45000, "quantity": 2}],
        }
        with patch("parser._model_text", side_effect=[
            json.dumps(extracted), '["牛小腸 2人份","青春牛小腸"]',
        ]) as model:
            fields = parse_receipt_text(f"{original}\n소곱창 2인 45,000\n합계 45,000원", True)
        self.assertEqual([call.args[1] for call in model.call_args_list], ["extract", "translate"])
        self.assertIn(json.dumps(["소곱창 2인", original], ensure_ascii=False), model.call_args.args[0])
        self.assertEqual(fields["description"], "青春牛小腸")
        self.assertEqual(fields["originalDescription"], original)
        self.assertEqual(fields["items"], [
            {"name": "牛小腸 2人份", "originalName": "소곱창 2인", "amount": 45000, "quantity": 2},
        ])

    @patch("parser._get_minimax_key", return_value="test")
    def test_failed_translation_preserves_merchant_and_warns(self, key):
        verified = {"description": "베러미약국", "originalAmount": 4900, "discount": 0, "items": [
            {"name": "우유", "originalName": "우유", "quantity": 1, "amount": 4900},
        ]}
        for response in (TimeoutError(), '["牛奶", "Better Me 약국"]', '["牛奶"]'):
            with self.subTest(response=response), patch("parser._model_text", side_effect=[response]) as model:
                result = parse_receipt_text("베러미약국\n합계 4,900원", True, verified=verified)
            self.assertEqual(result["description"], "베러미약국")
            self.assertEqual(result["originalDescription"], "베러미약국")
            self.assertTrue(result["needsReview"])
            self.assertTrue(any("店名尚未完成翻譯" in warning for warning in result["warnings"]))
            model.assert_called_once()

    @patch("parser._get_minimax_key", return_value="test")
    def test_hangul_merchant_only_uses_extraction_response(self, key):
        with patch("parser._model_text", return_value=json.dumps({
            "description": "청춘소곱창", "translatedDescription": "青春牛小腸", "items": [],
        })) as model:
            fields = parse_receipt_text("청춘소곱창\n합계 10,000원", True)
        self.assertEqual(fields["description"], "青春牛小腸")
        self.assertEqual(fields["originalDescription"], "청춘소곱창")
        model.assert_called_once()
        self.assertEqual(model.call_args.args[1], "extract")

    @patch("parser._get_minimax_key", return_value="test")
    def test_only_unmapped_kana_merchant_is_translated(self, key):
        for merchant, expected in [
            ("日月商行", "日月商行"), ("Nice Mart", "Nice Mart"),
            ("ローソン", "Lawson"), ("カフェ みずき", "水木咖啡館"),
        ]:
            with self.subTest(merchant=merchant):
                extracted = {"description": merchant, "items": [
                    {"name": "ミルク", "originalName": "ミルク", "amount": 220},
                ]}
                batch = ["牛奶", expected] if merchant == "カフェ みずき" else ["牛奶"]
                with patch("parser._model_text", side_effect=[json.dumps(extracted), json.dumps(batch)]) as model:
                    fields = parse_receipt_text(f"{merchant}\nミルク 220\n合計 ¥220", True)
                self.assertEqual(fields["description"], expected)
                self.assertEqual(fields["originalDescription"], merchant)
                self.assertIn(json.dumps(["ミルク"] + ([merchant] if len(batch) == 2 else []),
                                         ensure_ascii=False), model.call_args.args[0])
                self.assertEqual(model.call_count, 2)

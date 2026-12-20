"""Regression cases for realistic Korean receipt OCR text.

Every case feeds synthetic receipt text through the real parser twice:

* rule-only (``extract_items=False``) to cover the deterministic
  ``_currency`` / ``DATE`` / ``_total`` logic, and
* with a mocked AI extraction model (``extract_items=True``, no network calls)
  to cover item quantity / subtotal normalisation.

The mocked model reply deliberately omits ``currency`` and ``occurredAt`` so
those fields can only come from the deterministic rules.
"""

import json
import sys
from pathlib import Path
import unittest
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from parser import parse_receipt_text


def parse_with_model(text, payload):
    """Run parse_receipt_text with a mocked AI model reply (no real API call)."""
    api = MagicMock()
    api.return_value.__enter__.return_value.read.return_value = json.dumps(
        {"content": [{"type": "text", "text": json.dumps(payload)}]}
    ).encode()
    with patch("parser._get_minimax_key", return_value="test"), patch("urllib.request.urlopen", api):
        return parse_receipt_text(text, extract_items=True)


def item(original_name, name, quantity, amount):
    return {"originalName": original_name, "name": name, "quantity": quantity, "amount": amount}


def model(description, category, total, items):
    """AI reply without currency/occurredAt, so rules must supply both."""
    return {
        "description": description,
        "category": category,
        "originalAmount": total,
        "items": items,
    }


class KoreanReceiptCase(unittest.TestCase):
    def assert_receipt(self, text, payload, total, occurred_at, items):
        rule = parse_receipt_text(text)
        self.assertEqual(rule["currency"], "KRW")
        self.assertEqual(rule["originalAmount"], total)
        self.assertEqual(rule["occurredAt"], occurred_at)

        full = parse_with_model(text, payload)
        self.assertEqual(full["currency"], "KRW")
        self.assertEqual(full["originalAmount"], total)
        self.assertEqual(full["occurredAt"], occurred_at)
        self.assertEqual([(i["quantity"], i["amount"]) for i in full["items"]], items)


class KoreanConvenienceStoreReceiptTests(KoreanReceiptCase):
    def test_gs25_receipt(self):
        text = """GS25
서울특별시 종로구 세종대로 23
TEL 02-1234-5678
2026-12-18 09:12
삼각김밥 참치마요 1,400
바나나맛 우유 1,800
합계 3,200원
부가세 291원
"""
        self.assert_receipt(text, model(
            "GS25", "food", 3200,
            [item("삼각김밥 참치마요", "鮪魚美乃滋三角飯糰", 1, 1400),
             item("바나나맛 우유", "香蕉牛奶", 1, 1800)],
        ), 3200, "2026-12-18T09:12", [(1, 1400), (1, 1800)])

    def test_cu_receipt(self):
        text = """CU
부산광역시 해운대구 우동 12
2026.12.19 21:40
삼다수 2L 2,200
초코파이 3,500
합계 5,700원
"""
        self.assert_receipt(text, model(
            "CU", "food", 5700,
            [item("삼다수 2L", "三多水 2L", 1, 2200),
             item("초코파이", "巧克力派", 1, 3500)],
        ), 5700, "2026-12-19T21:40", [(1, 2200), (1, 3500)])

    def test_seven_eleven_receipt_with_korean_date_words(self):
        text = """세븐일레븐
서울특별시 마포구 홍대입구 12
2026년 12월 20일 08:05
도시락 불고기 5,900
핫식스 2,000
합계 7,900원
"""
        self.assert_receipt(text, model(
            "세븐일레븐", "food", 7900,
            [item("도시락 불고기", "烤肉便當", 1, 5900),
             item("핫식스", "Hot6 能量飲料", 1, 2000)],
        ), 7900, "2026-12-20T08:05", [(1, 5900), (1, 2000)])

    def test_convenience_store_receipt_with_two_digit_year(self):
        text = """GS25
인천광역시 중구 공항로 272
26/12/20 13:25
김밥 3,000
합계 3,000원
"""
        self.assert_receipt(text, model(
            "GS25", "food", 3000,
            [item("김밥", "海苔飯捲", 1, 3000)],
        ), 3000, "2026-12-20T13:25", [(1, 3000)])


class KoreanRestaurantReceiptTests(KoreanReceiptCase):
    def test_restaurant_receipt_with_service_charge(self):
        text = """한옥마을 맛집
서울특별시 종로구 북촌로 12
2026/12/19 19:30
김치찌개 9,000
공기밥 1,000
소주 5,000
소계 15,000
부가세 1,364
봉사료 1,500
합계 16,500원
"""
        self.assert_receipt(text, model(
            "한옥마을 맛집", "food", 16500,
            [item("김치찌개", "泡菜湯", 1, 9000),
             item("공기밥", "白飯", 1, 1000),
             item("소주", "燒酒", 1, 5000)],
        ), 16500, "2026-12-19T19:30", [(1, 9000), (1, 1000), (1, 5000)])

    def test_cafe_receipt(self):
        text = """카페 온도
서울특별시 성동구 연무장길 42
2026-12-20 15:22
아메리카노 4,500
카페라떼 5,000
합계 9,500원
"""
        self.assert_receipt(text, model(
            "카페 온도", "food", 9500,
            [item("아메리카노", "美式咖啡", 1, 4500),
             item("카페라떼", "拿鐵咖啡", 1, 5000)],
        ), 9500, "2026-12-20T15:22", [(1, 4500), (1, 5000)])


class KoreanDutyFreeReceiptTests(KoreanReceiptCase):
    def test_duty_free_receipt_with_won_symbols(self):
        text = """롯데면세점 명동점
서울특별시 중구 을지로 30
TAX FREE
2026-12-17 14:05
설화수 자음생 세럼 ₩132,000
후 비첩 순환 에센스 ₩88,000
면세 합계 ₩220,000
환급세액 ₩20,000
"""
        self.assert_receipt(text, model(
            "롯데면세점 명동점", "other", 220000,
            [item("설화수 자음생 세럼", "雪花秀 滋陰生人蔘精華", 1, 132000),
             item("후 비첩 순환 에센스", "后 拱辰享 循環精華", 1, 88000)],
        ), 220000, "2026-12-17T14:05", [(1, 132000), (1, 88000)])

    def test_duty_free_receipt_mixing_won_word_and_won_symbol(self):
        text = """신라면세점 제주점
제주시 노연로 36
면세점 / TAX REFUND
2026-12-16 11:48
마스크팩 10매 18,000원
립밤 12,000원
면세 합계 ₩30,000
"""
        self.assert_receipt(text, model(
            "신라면세점 제주점", "other", 30000,
            [item("마스크팩 10매", "面膜 10片", 1, 18000),
             item("립밤", "護唇膏", 1, 12000)],
        ), 30000, "2026-12-16T11:48", [(1, 18000), (1, 12000)])


class KoreanMixedReceiptTests(KoreanReceiptCase):
    def test_multi_item_receipt_with_quantity_and_discount(self):
        text = """올리브마켓
서울특별시 강남구 테헤란로 100
2026.12.18 18:45
우유 1L 2 x 2,500 5,000
식빵 1 x 3,000 3,000
할인 -1,000
합계 7,000원
"""
        self.assert_receipt(text, model(
            "올리브마켓", "food", 7000,
            [item("우유 1L", "牛奶 1L", 2, 5000),
             item("식빵", "吐司", 1, 3000)],
        ), 7000, "2026-12-18T18:45", [(2, 5000), (1, 3000)])

    def test_total_without_any_currency_symbol(self):
        text = """서울식당
2026-12-16 12:10
비빔밥 8,000
된장찌개 7,000
합계 15,000
"""
        self.assert_receipt(text, model(
            "서울식당", "food", 15000,
            [item("비빔밥", "韓式拌飯", 1, 8000),
             item("된장찌개", "大醬湯", 1, 7000)],
        ), 15000, "2026-12-16T12:10", [(1, 8000), (1, 7000)])

    def test_receipt_with_mixed_english_item_names(self):
        text = """STARBUCKS COFFEE 서울역점
2026-12-15 10:03
Caffe Latte 5,500
Chocolate Croissant 4,200
합계 9,700원
"""
        self.assert_receipt(text, model(
            "星巴克", "food", 9700,
            [item("Caffe Latte", "拿鐵咖啡", 1, 5500),
             item("Chocolate Croissant", "巧克力可頌", 1, 4200)],
        ), 9700, "2026-12-15T10:03", [(1, 5500), (1, 4200)])


class KoreanVatSplitLineReceiptTests(KoreanReceiptCase):
    """Receipt with no total label and 부가세 split from its amount.

    The VAT row label "부가세" sits on its own line and "1,090원" on the next;
    the standalone VAT amount must not be used as the total.
    """

    TEXT = """서울국수
서울특별시 서대문구 신촌로 11
2026-12-14 13:00
잔치국수 8,000
김말이 3,000
부가세
1,090원
"""
    PAYLOAD = model(
        "서울국수", "food", 11000,
        [item("잔치국수", "韓式宴會麵", 1, 8000),
         item("김말이", "海苔粉絲捲", 1, 3000)],
    )

    def test_vat_amount_on_its_own_line_is_not_used_as_total(self):
        # No labeled total: the rule-only path must not fall back to the VAT
        # amount, and the model path uses the AI total.
        rule = parse_receipt_text(self.TEXT)
        self.assertEqual(rule["currency"], "KRW")
        self.assertIsNone(rule["originalAmount"])
        self.assertEqual(rule["occurredAt"], "2026-12-14T13:00")

        full = parse_with_model(self.TEXT, self.PAYLOAD)
        self.assertEqual(full["currency"], "KRW")
        self.assertEqual(full["originalAmount"], 11000)
        self.assertEqual([(i["quantity"], i["amount"]) for i in full["items"]], [(1, 8000), (1, 3000)])


class KoreanRuleOnlyDescriptionTests(unittest.TestCase):
    """Store name without the AI model (extract_items=False or model failure).

    A line that mixes Korean with Latin letters such as "부가세(VAT) 1,090원"
    must not be preferred over the real Hangul store name.
    """

    TEXT = """서울식당
서울특별시 서대문구 신촌로 11
2026-12-14 13:00
잔치국수 6,000
김말이 3,000
합계 9,090원
부가세(VAT) 1,090원
"""

    def test_rule_only_description_is_not_the_vat_line(self):
        result = parse_receipt_text(self.TEXT)
        self.assertEqual(result["currency"], "KRW")
        self.assertEqual(result["originalAmount"], 9090)
        self.assertEqual(result["occurredAt"], "2026-12-14T13:00")
        self.assertNotIn("부가세", result["description"])
        self.assertEqual(result["description"], "서울식당")


if __name__ == "__main__":
    unittest.main()

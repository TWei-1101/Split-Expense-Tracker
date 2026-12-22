"""Normalize item discounts and associate explicit negative receipt rows."""
from decimal import Decimal, InvalidOperation
import math
import re

from receipt_amount import normalize_grouping

from korean_table import mask_card_id_rows

DISCOUNT_LABEL = re.compile(r"행사|할인|쿠폰|増量|値引|割引|折扣|優惠|買一送一|discount", re.I)
NEGATIVE_PRICE = re.compile(r"[-−－]\s*[₩￦￥¥]?\s*(\d{1,3}(?:[,，]\s*\d{3})+|\d+(?:\.\d{1,2})?)\s*(?:원|円)?$")
FINAL_TOTAL = re.compile(r"^(?:합\s*계|총액|결제금액|合計|總計|總額|实付|實付|TOTAL)\b", re.I)
IMMEDIATE_REFUND_LABEL = r"즉시\s*환급|택스\s*리펀드|Immediate\s+Tax\s+Refund"
SUMMARY_LABEL = re.compile(rf"^(?:전체\s*할인|총\s*할인|OY\s*할인|{IMMEDIATE_REFUND_LABEL}|整單折扣|總折扣|TOTAL\s+DISCOUNT)", re.I)
BARE_DISCOUNT = re.compile(r"^(?:할인|折扣|割引|値引|discount)\s*[:：]?\s*$", re.I)
BUY_ONE_GET_ONE = re.compile(r"(?<!\d)1\s*\+\s*1(?!\d)")


def money(value):
    try:
        text = normalize_grouping(value) if isinstance(value, str) else str(value)
        amount = Decimal(re.sub(r"[,，\s]", "", text))
        if amount.is_finite() and math.isfinite(float(amount)):
            return amount
    except (InvalidOperation, ValueError):
        pass
    return None


def number(amount):
    return int(amount) if amount == amount.to_integral() else float(amount)


def discount_label(label):
    if re.search(r"쿠폰|折價券|優惠券|coupon", label, re.I):
        return "折價券"
    if re.search(r"매가행사|量販促銷折扣|超級特賣", label):
        return "特價優惠"
    if BUY_ONE_GET_ONE.search(label) or "買一送一" in label:
        return "買一送一 (1+1)"
    if re.search("[\u4e00-\u9fff]", label) and not re.search(r"[가-힣ぁ-ヿ]|増量|値引|割引", label):
        return label.strip()
    return "促銷折扣" if re.search(r"행사|増量", label) else "品項折扣"


def read_discount(line):
    match = NEGATIVE_PRICE.search(line)
    if not match or not DISCOUNT_LABEL.search(line[:match.start()]):
        return None
    amount = money(match[1])
    return {"label": discount_label(line[:match.start()]), "amount": number(amount)} if amount else None


def item_discount_fields(item, amount):
    gross = money(item.get("grossAmount"))
    entries = item.get("discounts")
    if gross is None or gross <= amount or not isinstance(entries, list) or not entries:
        return {}
    discounts = []
    for entry in entries:
        if not isinstance(entry, dict) or not isinstance(entry.get("label"), str) or not entry["label"].strip():
            return {}
        value = money(entry.get("amount"))
        if value is None or value <= 0:
            return {}
        discounts.append({"label": discount_label(entry["label"]), "amount": number(value)})
    if sum(money(entry["amount"]) for entry in discounts) != gross - amount:
        return {}
    return {"grossAmount": number(gross), "discounts": discounts}


def attach_printed_discounts(text, items):
    """Recover a missed discount only when the preceding product and gross match."""
    lines = mask_card_id_rows([line.strip() for line in text.splitlines() if line.strip()])
    matched = set()
    for index, line in enumerate(lines):
        if not index or not read_discount(line) or read_discount(lines[index - 1]):
            continue
        if _receipt_discount_row(lines, index):
            continue
        previous = lines[index - 1]
        gross_match = re.search(r"(\d{1,3}(?:[,，]\s*\d{3})+|\d+(?:\.\d{1,2})?)\s*(?:원|円)?$", previous)
        if not gross_match:
            continue
        gross = money(gross_match[1])
        entries = []
        for row_index in range(index, len(lines)):
            discount = read_discount(lines[row_index])
            if not discount or _receipt_discount_row(lines, row_index):
                break
            entries.append(discount)
        net = gross - sum(money(entry["amount"]) for entry in entries)
        if net < 0:
            continue
        product_text = re.sub(r"\s+", "", previous[:gross_match.start()]).casefold()
        for item_index, item in enumerate(items):
            name = re.sub(r"\s+", "", item["originalName"]).casefold()
            if not name or name not in product_text or item_index in matched:
                continue
            matched.add(item_index)
            current = money(item["amount"])
            known = item.get("discounts", [])
            if not known and current in (gross, net):
                item.update(amount=number(net), grossAmount=number(gross), discounts=entries)
            elif current == gross and all(entry not in known for entry in entries):
                # The printed subtotal already includes the known discount.
                item.update(amount=number(net), discounts=known + entries)
            break


def _receipt_discount_row(lines, index):
    line = lines[index]
    price = NEGATIVE_PRICE.search(line)
    if not price:
        return False
    label = line[:price.start()].strip()
    return bool(SUMMARY_LABEL.match(label) or (
        BARE_DISCOUNT.fullmatch(label) and index + 1 < len(lines) and FINAL_TOTAL.match(lines[index + 1])
    ))


def printed_receipt_discount_entry(text):
    lines = mask_card_id_rows([line.strip() for line in text.splitlines() if line.strip()])
    for index, line in enumerate(lines):
        if _receipt_discount_row(lines, index):
            price = NEGATIVE_PRICE.search(line)
            label = "即時退稅" if re.match(IMMEDIATE_REFUND_LABEL, line, re.I) else "折扣"
            return {"label": label, "amount": number(money(price[1]))}
    return None


def printed_receipt_discount(text):
    entry = printed_receipt_discount_entry(text)
    return entry["amount"] if entry else None


def receipt_discount(structured, items, total):
    """A receipt summary may repeat discounts already attached to items."""
    discount = money(structured.get("discount"))
    total_amount = money(total)
    if discount is None or discount <= 0 or total_amount is None:
        return 0
    remaining = sum(money(item["amount"]) for item in items) - total_amount
    item_discounts = sum(money(entry["amount"]) for item in items for entry in item.get("discounts", []))
    if remaining > 0 and discount in (remaining, remaining + item_discounts):
        return number(remaining)
    return 0

"""Verify Korean immediate tax refunds against the amount actually tendered."""
import re

from korean_table import mask_card_id_rows
from receipt_discounts import money, number

_PRICE = r"[₩￦]?\s*[-−]?\s*(\d{1,3}(?:[,.]\s*\d{3})+|\d+)\s*(?:원|KRW)?"
_REFUND = r"택스\s*리펀드|즉시\s*환급|Immediate\s+Tax\s+Refund"
_BILL = r"결제\s*금액"
_TENDER = r"LINE\s*PAY|(?:신용\s*)?카드(?:\s*(?:결제|승인)\s*금액)?|승인\s*금액"


def _amounts(lines, labels):
    pattern = re.compile(rf"^(?:{labels})\s*[:：]?\s*({_PRICE})?$", re.I)
    amounts = set()
    for index, line in enumerate(lines):
        match = pattern.fullmatch(line)
        if not match:
            continue
        candidates = [match[2]] if match[2] else [
            value[1] for offset in (-1, 1) if 0 <= index + offset < len(lines)
            and (value := re.fullmatch(_PRICE, lines[index + offset], re.I))
        ]
        for value in candidates:
            digits = re.sub(r"\D", "", value)
            if len(digits) > 1 and int(digits[0]) == 0:
                continue
            amounts.add(money(digits))
    return amounts


def immediate_refund(text):
    """Return the printed bill, tender and refund when they form one equation."""
    # Keep row positions so a tender label cannot read across masked card IDs.
    lines = mask_card_id_rows([line.strip() for line in text.splitlines() if line.strip()])
    bills = _amounts(lines, _BILL)
    refunds = _amounts(lines, _REFUND)
    tendered = _amounts(lines, _TENDER)
    if len(bills) != 1 or len(refunds) != 1:
        return None
    bill, = bills
    refund, = refunds
    paid = bill - refund
    if refund > 0 and paid > 0 and paid in tendered:
        return {"bill": number(bill), "originalAmount": number(paid), "discount": number(refund)}
    return None

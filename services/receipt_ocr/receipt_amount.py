"""Normalize OCR's grouped monetary amounts while preserving decimal places."""
import re

GROUPED_AMOUNT = r"\d{1,3}(?:[.,，．][^\S\r\n]*\d{3})+"
_GROUP = re.compile(rf"(?<![\d.,，．]){GROUPED_AMOUNT}(?!\d)")


def normalize_grouping(text):
    return _GROUP.sub(lambda match: re.sub(r"[.,，．][^\S\r\n]*", ",", match[0]), text)

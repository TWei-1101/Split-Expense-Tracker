"""Keep tax refund forms and identifying fields out of receipt OCR results."""
import re

from receipt_quality import build_document
from taxfree_form import standalone_form

_TAX_FORM = re.compile(r"^\s*(?:GLOBAL\s*TAX\s*FREE|Immediate\s+Tax\s+Refund)\b", re.I | re.M)
_PASSPORT = re.compile(r"여\s*권|pass\s*port", re.I)
_ITEM_HEADER = re.compile(r"^(?:상품명(?:/제조사)?|상품)$")
_TOTAL = re.compile(r"^(?:결제\s*금액|판매\s*계|합\s*계|총\s*액|TOTAL\b)", re.I)
_PERSONAL = re.compile(
    r"여권|성명|구매자명|고객명|카드\s*번호|승인\s*번호|구매\s*(?:번호|일련번호|순번)"
    r"|passport|(?:card|approval|purchase)\s*(?:no\b|number)|(?:^|\s)(?:full\s+)?name\s*[:：]",
    re.I,
)


def _is_sales_slip(boxes):
    texts = [box["text"].strip() for box in boxes]
    return (any(_ITEM_HEADER.fullmatch(text) for text in texts)
            and any(_TOTAL.match(text) for text in texts)
            and not any(_TAX_FORM.match(text) or _PASSPORT.search(text) for text in texts))


def _sales_slip_boxes(document):
    boxes = [box for line in document.get("lines", []) for box in line["boxes"]]
    tax_headers = [box for box in boxes if _TAX_FORM.match(box["text"]) or _PASSPORT.search(box["text"])]
    item_headers = [box for box in boxes if _ITEM_HEADER.fullmatch(box["text"].strip())]
    for tax in tax_headers:
        for item in item_headers:
            if item["x"] - (tax["x"] + tax["w"]) >= item["w"]:
                # The table header is inset from the left edge of the sales slip.
                boundary = (tax["x"] + tax["w"] + item["x"]) / 2
                right = [box for box in boxes if box["x"] >= boundary]
                if _is_sales_slip(right):
                    return right
            if tax["x"] - (item["x"] + item["w"]) >= item["w"]:
                # The receipt occupies the left column. Its prices can run
                # substantially farther right than the first item header box.
                left_edge = min(box["x"] for box in boxes)
                right_edge = max(box["x"] + box["w"] for box in boxes)
                boundary = (left_edge + right_edge) / 2
                if item["x"] + item["w"] < boundary < tax["x"]:
                    left = [box for box in boxes if box["x"] + box["w"] <= boundary]
                    if _is_sales_slip(left):
                        return left
    # A standalone form or merged columns cannot be safely sent to extraction.
    return []


def sanitize_receipt(document):
    return prepare_receipt(document)[0]


def prepare_receipt(document):
    """Remove tax forms before extraction and remove PII from OCR evidence."""
    if isinstance(document, str):
        if _TAX_FORM.search(document) or _PASSPORT.search(document):
            return standalone_form(document) or ("", None)
        return "\n".join(line for line in document.splitlines() if not _PERSONAL.search(line)), None

    text = document["text"]
    lines = document.get("lines", [])
    combined = _TAX_FORM.search(text) or _PASSPORT.search(text) or any(
        _TAX_FORM.match(box["text"]) or _PASSPORT.search(box["text"]) for line in lines for box in line["boxes"]
    )
    if combined:
        boxes = _sales_slip_boxes(document)
        if not boxes:
            text, verified = standalone_form(document) or ("", None)
            return {"engine": document.get("engine", "unknown"), "text": text, "lines": []}, verified
        document = build_document(boxes, document.get("engine", "unknown"))

    lines = document.get("lines", [])
    safe_lines = [line for line in lines if not _PERSONAL.search(line["text"])]
    if len(safe_lines) != len(lines):
        return {**document, "lines": safe_lines, "text": "\n".join(line["text"] for line in safe_lines)}, None
    if not lines and _PERSONAL.search(document["text"]):
        return {**document, "text": sanitize_receipt(document["text"])}, None
    return document, None

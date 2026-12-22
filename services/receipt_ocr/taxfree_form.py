"""Read only transaction fields from a standalone Korean refund form."""
import re

_CUSTOMER = re.compile(r"여권|passport|fullname|성명|구매자|customer|고객명", re.I)
_PRIVATE = re.compile(r"구매일련번호|단말기|카드|승인|전화|사업자|terminal|serial|card|approval|phone|tel:", re.I)
_LABELS = {
    "gross": r"판매가격|Total Amount",
    "vat": r"부가세|V\.?A\.?T\.?",
    "refund": r"즉시환급|Refund Amount",
    "paid": r"결제금액|Purchase Price",
}
_PRICE = r"(?:[1-9]\d{0,2}(?:,\d{3}){1,2}|[1-9]\d{1,7})"
_NAME = r"[가-힣][가-힣 ]{0,39}"
_DATE = re.compile(r"\b20\d\d[-./]\d\d[-./]\d\d\s+\d\d:\d\d(?::\d\d)?\b")


def _amount(value):
    return int(value.replace(",", ""))


def _rows(document):
    if isinstance(document, dict) and document.get("lines"):
        return document["lines"]
    text = document if isinstance(document, str) else document["text"]
    return [{"text": line, "boxes": []} for line in text.splitlines()]


def _read_table(rows):
    # Vision can group a price with the next label on a skewed slip.
    # Order the two columns independently, including VAT to keep alignment.
    labels, prices, names, quantities = [], [], [], []
    items = []
    for index, row in enumerate(rows):
        # Intact item rows can be read directly, including multi-item forms.
        item = re.fullmatch(rf"({_NAME})\s+([1-9]\d?)\s+({_PRICE})", row["text"].strip())
        if item:
            items.append({"name": item[1], "originalName": item[1],
                          "quantity": int(item[2]), "amount": _amount(item[3])})
            continue
        cells = row["boxes"] or [{"text": row["text"]}]
        for cell in cells:
            value = cell["text"].strip()
            y = cell.get("y", index) + cell.get("h", 0) / 2
            label = next((key for key, pattern in _LABELS.items()
                          if re.search(rf"(?:{pattern})(?=\s|:|$)", value, re.I)), None)
            if label:
                labels.append((y, label))
                match = re.search(rf"(?:\s|:)({_PRICE})원?$", value)
                if match:
                    prices.append((y, _amount(match[1])))
            elif re.fullmatch(_PRICE, value) and ("," in value or len(value) >= 4):
                prices.append((y, _amount(value)))
            elif re.fullmatch(r"[1-9]\d?", value):
                quantities.append(int(value))
            elif re.fullmatch(_NAME, value):
                names.append(value)
    keys = [key for _, key in sorted(labels)]
    if len(keys) != len(set(keys)) or not {"gross", "refund", "paid"} <= set(keys):
        return None
    amounts = [amount for _, amount in sorted(prices)]
    if not items and len(names) == len(quantities) == 1 and amounts:
        items.append({"name": names[0], "originalName": names[0],
                      "quantity": quantities[0], "amount": amounts.pop(0)})
    elif names or quantities:
        return None
    if len(amounts) != len(keys):
        return None
    totals = dict(zip(keys, amounts))
    if sum(item["amount"] for item in items) != totals["gross"]:
        return None
    if totals["gross"] - totals["refund"] != totals["paid"]:
        return None
    return items, totals


def standalone_form(document):
    """Project only validated fields. Never copy raw rows or metadata into evidence."""
    merchant = date = None
    retailer_next = uniqlo = False
    goods = None
    for row in _rows(document):
        line = row["text"].strip()
        compact = re.sub(r"\s+", "", line)
        if _CUSTOMER.search(compact):
            break
        if _PRIVATE.search(compact):
            retailer_next = False
            continue
        if retailer_next:
            if re.fullmatch(r"[가-힣A-Za-z ]{2,50}점", line):
                merchant = line
            retailer_next = False
        if re.search(r"판매자|\bRETAILER\b", line, re.I):
            retailer_next = True
        if re.search(r"(?:^|\s|://)(?:www\.)?uniqlo\.co\.kr(?:/|$)", line, re.I):
            uniqlo = True
        if goods is None and (match := _DATE.search(line)):
            date = match[0]
        if re.search(r"Description of Goods|상품명|품명", line, re.I):
            goods = []
        elif goods is None and merchant and re.fullmatch(rf"{_NAME}\s+[1-9]\d?\s+{_PRICE}", line):
            goods = [row]
        elif goods is not None:
            goods.append(row)
            if re.fullmatch(_PRICE, line) and len(goods) >= 3 and any(
                    re.search(_LABELS["paid"], r["text"], re.I) for r in goods):
                break

    table = _read_table(goods or [])
    if not merchant or not table:
        return None
    if uniqlo and "uniqlo" not in merchant.lower():
        merchant = "UNIQLO " + merchant
    items, totals = table
    evidence = [merchant, date, *(f"{i['name']} {i['quantity']} {i['amount']}" for i in items),
                f"판매가격 {totals['gross']}", f"즉시환급 {totals['refund']}", f"결제금액 {totals['paid']}"]
    refund = totals["refund"]
    verified = {"description": merchant, "currency": "KRW", "originalAmount": totals["paid"],
                "discount": refund, "receiptDiscounts": [{"label": "即時退稅", "amount": refund}],
                "items": items}
    return "\n".join(filter(None, evidence)), verified

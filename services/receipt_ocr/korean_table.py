"""Recover Korean numbered tables when both printed accounting checks agree."""
import re

from receipt_amount import GROUPED_AMOUNT

# Vision sometimes reads the trailing won glyph as 2. Only apply this repair
# to grouped integer prices in a Korean money column, never bare digit strings.
_GROUPED = GROUPED_AMOUNT
_PRICE = re.compile(rf"[-−]?\s*[₩￦]?\s*({_GROUPED}|\d+)\s*(?:원|2)?")
_LABEL = re.compile(r"(즉시환급|할인|거래금액|부가가치세|부가세|합계)[:：]?")
_NUMBERED = re.compile(r"^(\d{2})\s+(.+)")


_CARD_ID = re.compile(r"카드[/／]승인(?:번호)?|승인번호|카드번호")
_CARD_NUMBER_ROW = re.compile(r"\d[\d*＊-]{4,}(?:\s+\d[\d*＊-]{4,})*")


def mask_card_id_rows(lines):
    """Blank Korean card/approval metadata and its wrapped IDs in place."""
    masked = lines.copy()
    for index, line in enumerate(lines):
        label = _CARD_ID.search("".join(line.split()))
        if not label:
            continue
        masked[index] = ""
        # A combined label can wrap each of its two fields onto its own row.
        limit = 2 if label[0].startswith(("카드/", "카드／")) and not re.search(r"\d", line) else 1
        for following in range(index + 1, min(index + limit + 1, len(lines))):
            if not _CARD_NUMBER_ROW.fullmatch(lines[following]):
                break
            masked[following] = ""
    return masked


def normalize_won(text):
    return re.sub(rf"(?<![\d.,])({_GROUPED})2(?=\s*$)", r"\1원", text)


def _price(text):
    match = _PRICE.fullmatch(text.strip())
    if match:
        return int(re.sub(r"\D", "", match[1]))
    return None


def _center(box):
    return box["y"] + box["h"] / 2


def verified_table(document):
    """Read each column top to bottom; skew varies between header and footer."""
    if "상품명" not in document.get("text", ""):
        return None
    boxes = sorted((box for line in document.get("lines", []) for box in line["boxes"]
                    if all(k in box for k in ("x", "y", "h", "text"))), key=_center)
    unit = next((b for b in boxes if "단가" in b["text"]), None)
    amount = next((b for b in boxes if b["text"].strip() == "금액"), None)
    if not unit or not amount or unit["x"] >= amount["x"]:
        return None
    span = amount["x"] - unit["x"]
    left = unit["x"] - 0.25 * span
    right = amount["x"] - 0.25 * span
    names, units, counts, sums, labels, values = [], [], [], [], [], []
    for b in boxes:
        if _center(b) <= max(_center(unit), _center(amount)):
            continue
        text = b["text"].strip()
        label = _LABEL.fullmatch("".join(text.split()))
        if label:
            labels.append(label[1])
        elif b["x"] < left:
            if labels:
                continue
            numbered = _NUMBERED.match(text)
            if numbered:
                if int(numbered[1]) != len(names) + 1:
                    return None
                name = numbered[2]
                # The first row may combine the product and unit price.
                tail = re.search(rf"\s+({_GROUPED})$", name)
                if tail:
                    units.append(_price(tail[1]))
                    name = name[:tail.start()]
                names.append(name)
            elif names and re.search("[가-힣]", text):
                # Wrapped Korean words often leave one final syllable on the next row.
                joiner = "" if re.match(r"^[가-힣]\s", text) else " "
                names[-1] += joiner + text
        else:
            value = _price(text)
            if value is None:
                continue
            # The first footer value can precede its label by a full row.
            if labels or text.startswith(("-", "−")) or (text.endswith("원") and b["x"] < right):
                values.append(value)
            elif b["x"] >= right:
                sums.append(value)
            elif b["x"] < unit["x"] + span * 0.35:
                units.append(value)
            else:
                counts.append(value)
        if labels and labels[-1] == "합계" and len(values) == len(labels):
            break

    # With an unsigned discount, its amount may appear before its label.
    if len(sums) == len(names) + 1 and len(labels) == len(values) + 1:
        values.insert(0, sums.pop())
    if not names or len(units) != len(names) or len(sums) != len(names):
        return None
    if len(labels) != len(values) or len(set(labels)) != len(labels):
        return None
    summary = dict(zip(labels, values))
    total = summary.get("합계")
    tax = summary.get("부가세", summary.get("부가가치세"))
    if not total or tax is None or "거래금액" not in summary or summary["거래금액"] + tax != total:
        return None
    discount = summary.get("즉시환급", 0) + summary.get("할인", 0)
    if sum(sums) - discount != total:
        return None
    items = []
    for name, price, subtotal in zip(names, units, sums):
        if not price or not subtotal or subtotal % price:
            return None
        qty = subtotal // price
        name = re.sub(r"^00TD\b", "OOTD", name)
        items.append(dict(name=name, originalName=name, amount=subtotal, quantity=qty))
    # Missing quantity glyphs are common, but visible counts must agree in order.
    quantities = iter(item["quantity"] for item in items)
    if any(count not in quantities for count in counts):
        return None
    receipt_discounts = [
        {"label": label, "amount": summary[key]}
        for key, label in (("즉시환급", "即時退稅"), ("할인", "折扣"))
        if summary.get(key, 0) > 0
    ]
    return {"items": items, "originalAmount": total, "discount": discount,
            "receiptDiscounts": receipt_discounts}


def verified_emart_table(document):
    """Recover emart24's product-name row followed by a barcode and prices."""
    from receipt_discounts import read_discount

    lines = [line["text"].strip() for line in document.get("lines", [])]
    branch = next((line for line in lines if line.startswith("이마트24 ")), None)
    if not branch:
        return None
    header = next((i for i, line in enumerate(lines)
                   if all(word in line for word in ("상품", "단가", "수량", "금액"))), None)
    if header is None:
        return None

    items = []
    pending_name = None
    for line in lines[header + 1:]:
        if re.match(r"관세물품가액|부가세|합\s*계|합할|결제금액", line):
            break
        if discount := read_discount(line):
            if not items or pending_name:
                return None
            item = items[-1]
            item.setdefault("grossAmount", item["amount"])
            item.setdefault("discounts", []).append(discount)
            item["amount"] -= discount["amount"]
            if item["amount"] < 0:
                return None
            continue
        compact = re.sub(r"(?<=[,.])\s+(?=\d{3}(?!\d))", "", line)
        prices = re.fullmatch(r"(\d{8,14})\s+(\S+)\s+(?:(\d+)\s+)?(\S+)", compact)
        if prices:
            unit, gross = _price(prices[2]), _price(prices[4])
            if not pending_name or not unit or not gross or gross % unit:
                return None
            quantity = gross // unit
            if prices[3] and int(prices[3]) != quantity:
                return None
            items.append(dict(name=pending_name, originalName=pending_name, amount=gross, quantity=quantity))
            pending_name = None
        elif not pending_name and re.search("[가-힣]", line):
            pending_name = line
        else:
            return None

    if pending_name or not items or not any("discounts" in item for item in items):
        return None
    payments = [m[1] for line in lines if (m := re.fullmatch(r"결제\s*금액\s*[:：]?\s*(.+)", line))]
    if len(payments) != 1:
        return None
    total = _price(payments[0])
    if not total or sum(item["amount"] for item in items) != total:
        return None
    # emart24 prints a branch-name suffix that can be clipped at the right edge.
    if not branch.endswith("점"):
        branch += "점"
    return {"items": items, "originalAmount": total, "discount": 0, "description": branch}


def oliveyoung_store(lines):
    for line in lines:
        named_store = re.fullmatch(r"(?:CJ)?올리브영\s*\(주\)\s*(올리브영\s+.+)", line)
        if named_store:
            return re.sub(r"\s+IG$", "", named_store[1]).strip()
    return None


def verified_oliveyoung_table(document, refund):
    """Read numbered Olive Young lines and link the printed coupons to items."""
    from receipt_discounts import read_discount

    if not refund:
        return None
    lines = [line["text"].strip() for line in document.get("lines", [])]
    store = oliveyoung_store(lines)
    if not store:
        return None
    header = next((i for i, line in enumerate(lines)
                   if all(word in line for word in ("상품명", "단가", "수량"))), None)
    if header is None:
        return None

    items = []
    pending = None
    for line in lines[header + 1:]:
        if match := re.fullmatch(r"(\d{1,2})\)\s*[@ⓞ]?\s*(.+)", line):
            if pending or int(match[1]) != len(items) + 1:
                return None
            pending = match[2]
            continue
        if pending:
            compact = re.sub(r"(?<=[,.])\s+(?=\d{3}(?!\d))", "", line)
            prices = re.fullmatch(r"(?:\d{8,14}\s+)?(\S+)\s+(\d+)\s+(\S+)", compact)
            if not prices:
                return None
            unit, qty, subtotal = _price(prices[1]), int(prices[2]), _price(prices[3])
            if not unit or not qty or subtotal is None:
                return None
            gross = unit * qty
            on_sale = "매가행사" in pending
            if subtotal > gross or (subtotal < gross and not on_sale):
                return None
            name = pending.replace("매가행사", "").strip()
            item = {"name": name, "originalName": name, "amount": subtotal, "quantity": qty}
            if gross != subtotal:
                item.update(grossAmount=gross, discounts=[{"label": "特價優惠", "amount": gross - subtotal}])
            items.append(item)
            pending = None
            continue
        if "쿠폰" in line and (coupon := read_discount(line)):
            if not items or items[-1]["amount"] < coupon["amount"]:
                return None
            item = items[-1]
            item.setdefault("grossAmount", item["amount"])
            item.setdefault("discounts", []).append(coupon)
            item["amount"] -= coupon["amount"]
            continue
        if items:
            break
    if pending or not items or sum(item["amount"] for item in items) != refund["bill"]:
        return None
    return {**refund, "items": items, "description": store}

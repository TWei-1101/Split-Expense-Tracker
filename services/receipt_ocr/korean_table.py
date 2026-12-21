"""Recover Korean numbered tables when both printed accounting checks agree."""
import re

# Vision sometimes reads the trailing won glyph as 2. Only apply this repair
# to grouped integer prices in a Korean money column, never bare digit strings.
_GROUPED = r"\d{1,3}(?:[.,]\s*\d{3})+"
_PRICE = re.compile(rf"[-−]?\s*[₩￦]?\s*({_GROUPED}|\d+)\s*(?:원|2)?")
_LABEL = re.compile(r"(즉시환급|할인|거래금액|부가가치세|부가세|합계)[:：]?")
_NUMBERED = re.compile(r"^(\d{2})\s+(.+)")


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
    return {"items": items, "originalAmount": total, "discount": discount}

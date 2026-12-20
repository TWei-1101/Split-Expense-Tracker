from PIL import Image, ImageDraw, ImageFont
from server import extract_text_apple_vision
from tempfile import TemporaryDirectory

with TemporaryDirectory() as tmp:
    path = tmp + "/receipt.png"
    im = Image.new("RGB", (950, 480), "white")
    font = ImageFont.truetype("/System/Library/Fonts/AppleSDGothicNeo.ttc", 62)
    ImageDraw.Draw(im).multiline_text((60, 45), "서울 식당 영수증\n김치찌개 12,000원\n합계 12,000원", font=font, fill="black", spacing=42)
    im.save(path)
    document = extract_text_apple_vision(path)
    assert document and document["engine"] == "apple-vision"
    text = document["text"]
    print(text)
    assert "김치찌개" in text and "합계" in text

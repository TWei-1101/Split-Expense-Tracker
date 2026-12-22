"""Local-only receipt OCR API protected by Firebase ID tokens."""
from __future__ import annotations

import json
import os
import subprocess
import threading
from pathlib import Path
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from tempfile import NamedTemporaryFile

from parser import HANGUL, _get_minimax_key, parse_receipt_text
from request_timing import request_timing, stage
from receipt_quality import build_document
from korean_table import verified_emart_table, verified_oliveyoung_table, verified_table
from korean_refund import immediate_refund
from receipt_privacy import prepare_receipt
from admission import Admission

MAX_IMAGE_BYTES = 25 * 1024 * 1024
DEFAULT_ORIGINS = frozenset({"https://expense.771101.xyz", "https://expense-test.771101.xyz"})
SUPPORTED_IMAGES = frozenset({"image/jpeg", "image/png", "image/webp"})
SUFFIXES = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp"}
_rapid_engine = None
_rapid_lock = threading.Lock()


def service_revision():
    try:
        return subprocess.check_output(['git', '-C', str(Path(__file__).resolve().parents[2]),
                                        'rev-parse', 'HEAD'], timeout=2, stderr=subprocess.DEVNULL).decode().strip()
    except (OSError, subprocess.SubprocessError):
        return 'unknown'


def configured_origins() -> frozenset[str]:
    value = os.environ.get("RECEIPT_OCR_ALLOWED_ORIGINS", "")
    return frozenset(item.strip() for item in value.split(",") if item.strip()) or DEFAULT_ORIGINS


def allowed_origin(origin: str | None) -> bool:
    return origin in configured_origins()


def validate_upload(content_type: str | None, content_length: int) -> str | None:
    mime_type = (content_type or "").split(";", 1)[0].lower().strip()
    if mime_type not in SUPPORTED_IMAGES:
        return "unsupported_media_type"
    if content_length < 1 or content_length > MAX_IMAGE_BYTES:
        return "payload_too_large"
    return None


def verify_firebase_id_token(authorization: str | None) -> dict:
    if not authorization or not authorization.startswith("Bearer "):
        raise PermissionError("missing_bearer_token")
    token = authorization.removeprefix("Bearer ").strip()
    if not token:
        raise PermissionError("missing_bearer_token")
    try:
        import firebase_admin
        from firebase_admin import auth
    except ImportError as error:
        raise RuntimeError("firebase_admin_not_installed") from error
    if not firebase_admin._apps:
        firebase_admin.initialize_app()
    return auth.verify_id_token(token, check_revoked=True)


def extract_text_apple_vision(image_path: str) -> dict | None:
    enhanced_path = image_path + ".enh.jpg"
    try:
        import Vision
        from Cocoa import NSURL
        from PIL import Image, ImageEnhance

        target_path = image_path
        try:
            with Image.open(image_path) as im:
                im = ImageEnhance.Contrast(im).enhance(1.25)
                im = ImageEnhance.Sharpness(im).enhance(1.4)
                im.save(enhanced_path, format="JPEG", quality=95)
            target_path = enhanced_path
        except Exception:
            target_path = image_path

        url = NSURL.fileURLWithPath_(target_path)
        req = Vision.VNRecognizeTextRequest.alloc().init()
        req.setRecognitionLevel_(Vision.VNRequestTextRecognitionLevelAccurate)
        languages = ["ja-JP", "zh-Hant", "en-US", "ko-KR"]
        if hasattr(req, "supportedRecognitionLanguagesAndReturnError_"):
            supported, error = req.supportedRecognitionLanguagesAndReturnError_(None)
            if supported and not error:
                languages = [lang for lang in languages if lang in supported]
        req.setRecognitionLanguages_(languages)
        if hasattr(req, "setAutomaticallyDetectsLanguage_"):
            req.setAutomaticallyDetectsLanguage_(True)
        req.setUsesLanguageCorrection_(True)

        handler = Vision.VNImageRequestHandler.alloc().initWithURL_options_(url, None)
        success = handler.performRequests_error_([req], None)
        if success:
            results = req.results() or []
            boxes = []
            for r in results:
                cand = r.topCandidates_(1)
                if cand:
                    bbox = r.boundingBox()
                    y_top = 1.0 - (bbox.origin.y + bbox.size.height)
                    boxes.append({
                        "text": cand[0].string().strip(),
                        "confidence": float(cand[0].confidence()),
                        "y": y_top,
                        "x": bbox.origin.x,
                        "h": bbox.size.height,
                        "w": bbox.size.width,
                        "y_center": y_top + bbox.size.height / 2,
                    })

            if not boxes:
                return None

            return build_document(boxes, "apple-vision")
    except Exception:
        return None
    finally:
        if os.path.exists(enhanced_path):
            try:
                os.remove(enhanced_path)
            except OSError:
                pass
    return None


def _decode_image(image_path: str):
    try:
        from PIL import Image, ImageOps
        with Image.open(image_path) as img:
            transposed = ImageOps.exif_transpose(img)
            if transposed is not None:
                transposed.save(image_path)
    except Exception:
        pass


def extract_text(image_path: str) -> dict:
    with stage("decode"):
        _decode_image(image_path)
    with stage("vision"):
        vision_text = extract_text_apple_vision(image_path)
    if vision_text:
        return vision_text

    with stage("rapidocr"):
        return _extract_rapidocr(image_path)


def _extract_rapidocr(image_path: str) -> dict:
    global _rapid_engine
    try:
        from rapidocr_onnxruntime import RapidOCR
    except ImportError as error:
        raise RuntimeError("rapidocr_not_installed") from error
    # Reuse weights without assuming the inference engine is thread-safe.
    with _rapid_lock:
        if _rapid_engine is None:
            _rapid_engine = RapidOCR()
        result, _elapsed = _rapid_engine(image_path)
    boxes = []
    for row in result or []:
        if len(row) < 3 or not row[1]:
            continue
        xs = [float(point[0]) for point in row[0]]
        ys = [float(point[1]) for point in row[0]]
        boxes.append({"text": str(row[1]), "confidence": float(row[2]),
                      "x": min(xs), "y": min(ys), "w": max(xs) - min(xs), "h": max(ys) - min(ys)})
    return build_document(boxes, "rapidocr")


def parse_document(document):
    document, table = prepare_receipt(document)
    ocr_text = document["text"] if isinstance(document, dict) else document
    if not table and isinstance(document, dict):
        table = (verified_oliveyoung_table(document, immediate_refund(ocr_text))
                 or verified_table(document) or verified_emart_table(document))
    fields = parse_receipt_text(ocr_text, extract_items=bool(ocr_text.strip()), verified=table)
    if not ocr_text.strip():
        fields["warnings"] = ["未能辨識可用的收據內容，請核對原圖或手動輸入。"]
    if isinstance(document, dict):
        fields["ocr"] = document
        if document.get("engine") == "rapidocr" and (
                HANGUL.search(ocr_text) or any(marker in ocr_text.upper() for marker in ("₩", "￦", "KRW"))):
            fields.setdefault("warnings", []).append("RapidOCR 不支援韓文，請核對收據內容與金額。")
        low_confidence = any(box.get("confidence", 1) < 0.8
                             for line in document.get("lines", []) for box in line["boxes"])
        if low_confidence:
            fields.setdefault("warnings", []).append("部分收據文字辨識信心偏低，請對照原圖確認品名與數字。")
    fields["needsReview"] = bool(fields.get("warnings"))
    return fields


def make_handler(token_verifier=verify_firebase_id_token, ocr=extract_text, admission=None):
    admission = admission or Admission()
    revision = service_revision()
    class ReceiptHandler(BaseHTTPRequestHandler):
        server_version = "ReceiptOCR/1.0"

        def setup(self):
            super().setup()
            self.connection.settimeout(20)  # Bound incomplete/slow uploads.

        def log_message(self, _format, *_args):
            return  # Never log image data, OCR text, or Firebase tokens.

        def _cors(self):
            origin = self.headers.get("Origin")
            if allowed_origin(origin):
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")

        def _json(self, status, payload):
            if self.command == "POST":
                self._timing["status"] = int(status)
            self.send_response(status)
            self._cors()
            body = json.dumps(payload).encode("utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            if status == HTTPStatus.TOO_MANY_REQUESTS:
                self.send_header("Retry-After", "60" if payload.get('error') == 'rate_limited' else "10")
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass  # A cancelled browser request must not crash the worker.

        def do_OPTIONS(self):
            if not allowed_origin(self.headers.get("Origin")):
                self._json(HTTPStatus.FORBIDDEN, {"error": "origin_not_allowed"})
                return
            self.send_response(HTTPStatus.NO_CONTENT)
            self._cors()
            self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
            self.send_header("Access-Control-Max-Age", "600")
            self.end_headers()

        def do_GET(self):
            self._json(HTTPStatus.OK, {"status": "ok", "revision": revision, "ocrConcurrency": admission.capacity}) if self.path == "/healthz" else self._json(HTTPStatus.NOT_FOUND, {"error": "not_found"})

        def do_POST(self):
            with request_timing() as timing:
                self._handle_post(timing)

        def _handle_post(self, timing):
            self._timing = timing
            if self.path != "/v1/receipts:parse":
                self._json(HTTPStatus.NOT_FOUND, {"error": "not_found"})
                return
            if not allowed_origin(self.headers.get("Origin")):
                self._json(HTTPStatus.FORBIDDEN, {"error": "origin_not_allowed"})
                return
            try:
                identity = token_verifier(self.headers.get("Authorization"))
                uid = identity.get('uid') or identity.get('sub')
                if not uid:
                    raise PermissionError('missing_user_id')
            except PermissionError:
                self._json(HTTPStatus.UNAUTHORIZED, {"error": "unauthorized"})
                return
            except Exception:
                self._json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": "auth_unavailable"})
                return
            try:
                length = int(self.headers.get("Content-Length", "-1"))
            except ValueError:
                length = -1
            content_type = self.headers.get("Content-Type")
            error = validate_upload(content_type, length)
            if error:
                status = HTTPStatus.REQUEST_ENTITY_TOO_LARGE if error == "payload_too_large" else HTTPStatus.UNSUPPORTED_MEDIA_TYPE
                self._json(status, {"error": error})
                return
            rejected = admission.acquire(uid)
            if rejected:
                self._json(HTTPStatus.TOO_MANY_REQUESTS, {"error": rejected})
                return
            try:
                self._parse_upload(length, content_type)
            except TimeoutError:
                self._json(HTTPStatus.REQUEST_TIMEOUT, {"error": "upload_timeout"})
            finally:
                admission.release(uid)

        def _parse_upload(self, length, content_type):
            image = self.rfile.read(length)
            if len(image) != length:
                self._json(HTTPStatus.BAD_REQUEST, {"error": "incomplete_upload"})
                return
            mime_type = content_type.split(";", 1)[0].lower().strip()
            try:
                with NamedTemporaryFile(suffix=SUFFIXES[mime_type]) as image_file:
                    image_file.write(image)
                    image_file.flush()
                    document = ocr(image_file.name)
                    fields = parse_document(document)
            except RuntimeError as error:
                self._json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": str(error)})
                return
            except Exception:
                self._json(HTTPStatus.UNPROCESSABLE_ENTITY, {"error": "ocr_failed"})
                return
            self._json(HTTPStatus.OK, fields)
    return ReceiptHandler


def main():
    if not _get_minimax_key():
        print("MiniMax key not configured, using local model", flush=True)
    server = ThreadingHTTPServer((os.environ.get("RECEIPT_OCR_HOST", "127.0.0.1"), int(os.environ.get("RECEIPT_OCR_PORT", "8788"))), make_handler())
    server.serve_forever()


if __name__ == "__main__":
    main()

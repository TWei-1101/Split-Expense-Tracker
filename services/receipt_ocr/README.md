# Local receipt OCR service

`POST /v1/receipts:parse` accepts a raw JPEG, PNG, or WebP body (maximum 25 MB) and returns `description`, `originalAmount`, `currency`, `occurredAt`, and `items`.
It accepts requests only from the two expense domains and requires a valid Firebase ID token in `Authorization: Bearer <currentUser.getIdToken()>`.

## Install and run on the Mac mini

```bash
python3 -m venv ~/.venvs/receipt-ocr
~/.venvs/receipt-ocr/bin/pip install -r services/receipt_ocr/requirements.txt
export GOOGLE_APPLICATION_CREDENTIALS=/secure/path/firebase-service-account.json
~/.venvs/receipt-ocr/bin/python services/receipt_ocr/server.py
curl http://127.0.0.1:8788/healthz
```

The service deliberately binds to `127.0.0.1`; expose it only through an authenticated private tunnel or reverse proxy. Do not add the service-account JSON to this repository. Copy `com.example.receipt-ocr.plist.example` to `~/Library/LaunchAgents/com.example.receipt-ocr.plist`, replace `REPLACE_ME`, then run `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.example.receipt-ocr.plist`.

RapidOCR is local. The image is written to a temporary file only while OCR runs and is deleted before the HTTP response.

## Recognition and review

- Apple Vision is preferred; RapidOCR is the fallback. Both keep word boxes and confidence in the response's `ocr` object. Apple coordinates are normalized; RapidOCR coordinates are pixels. Rows are grouped relative to text height to avoid merging adjacent lines on tall receipts.
- The extraction model receives ordered original text, not the image, and extracts original item names, quantities and line subtotals. Translation is a separate name-only request; it cannot change the numeric fields. Existing known-product translations remain available. Translation failure retains the original name.
- `warnings` and `needsReview` report missing items, low OCR confidence (threshold 0.8), conflicting totals and unfinished kana or Hangul translation. The frontend shows these messages before saving. Confidence scores are engine-specific heuristics, not calibrated accuracy percentages.
- Printed totals are not overwritten to match item sums or AI totals. Tax/discount/service-charge differences require manual confirmation. A missing total may be provisionally inferred, with a review warning. OCR evidence is not persisted as an expense by the frontend.
- Text is still sent to the configured MiniMax service, or local oMLX fallback. No new image-model service is used. Separate translation can add latency and token usage.

Run offline regression tests with `python -m unittest discover -s services/receipt_ocr/tests`. Tests use synthetic geometry, receipt text and mocked model responses; they do not establish an accuracy improvement on actual photographs. Validate deployment on a labeled set of real receipts before claiming an accuracy percentage. Restart the Mac mini OCR service after updating its checkout.

## Availability and deployment

- The browser stops waiting after 120 seconds (including compression/auth), allows cancellation, and ignores late responses. Cancelling does not forcibly terminate an already-running OCR/native/model call or refund provider usage; the server retains its slot until work actually finishes.
- Each service process admits at most two requests concurrently, at most one per authenticated UID, and six accepted requests per UID per minute. Excess requests receive HTTP 429 and `Retry-After` instead of entering an unbounded queue. Limits reset on process restart; multiple instances require a shared limiter. Reverse-proxy limits are still recommended for pre-authentication traffic.
- Upload reads have a 20-second socket inactivity timeout. Model calls retain their existing individual timeouts. RapidOCR weights are reused under a lock. Native OCR has no hard execution deadline; restart the service if a native call hangs indefinitely.
- `/healthz` reports the Git revision captured when the handler starts and the concurrency cap. It is a liveness check, not an AI-model or Firebase readiness guarantee. After updating/restarting Mac mini, compare its revision with the intended commit.
- GitHub Actions runs frontend and offline backend tests. Missing deployment credentials or Pages deployment errors fail the job. A post-deploy check requires the custom domain's `deployment.json` to match the commit; a stale CDN or incorrect domain configuration is reported as failure.
- Pages deployment only updates the website. It does not deploy Firebase rules or update/restart the separate Mac mini OCR service. No SSH access has been configured by this change.

## Korean receipts

Apple Vision uses automatic language detection with Japanese, Traditional Chinese,
English and Korean (ko-KR) where supported. To check Korean recognition locally
on macOS with Pillow, PyObjC and AppleSDGothicNeo installed, run
`~/.venvs/receipt-ocr/bin/python services/receipt_ocr/verify_korean_vision.py`
from the repository root. It generates a temporary receipt and checks the OCR
directly without starting the HTTP service or calling a translation model.

The configured RapidOCR fallback does not support Korean. If it retains Hangul,
₩, ￦ or KRW, the response includes `needsReview: true` and a `warnings` array.
If all markers are lost, this warning cannot be guaranteed. Korean item names
are translated to Taiwanese Traditional Chinese. Failed translations keep the
original name and flag the response for review. Currency rules take priority
over supported model suggestions, with TWD as the final default.

## Model configuration and request timing

Both extraction and name translation default to `MiniMax-M2.5`. Set
`MINIMAX_MODEL` to override the model for both stages. The Anthropic response
parser reads the first `text` block and skips `thinking` blocks.

Credential lookup stops at the first usable source.

1. `MINIMAX_API_KEY` in the service environment.
2. `MINIMAX_API_KEY_FILE`, pointing to a single plain-text key or an OpenCode
   `auth.json` containing the key at `minimax-coding-plan.key`.
3. `models.providers.minimax.apiKey` in `/Users/twei/.openclaw/openclaw.json`.

Missing, unreadable or malformed key files fall through to the legacy setting.
Without a key the service prints `MiniMax key not configured, using local model`
and uses local oMLX. MiniMax HTTP 4xx/5xx errors produce one additional log
line with the stage and status code. The failed stage retries locally.
After extraction falls back to oMLX, translation also stays local.

For launchd, put the absolute path in the installed agent's
`EnvironmentVariables` dictionary. Keep the credential file readable only
by the service account. Never copy its contents into the plist or repository.
The following example takes effect only after an approved agent reload.

```xml
<key>MINIMAX_API_KEY_FILE</key>
<string>/absolute/path/to/auth.json</string>
<key>MINIMAX_MODEL</key>
<string>MiniMax-M2.5</string>
```

Each POST writes one `ocr_timing` JSON line with HTTP status, `decode_ms`,
`vision_ms`, `rapidocr_ms`, `extract_ms`, `translate_ms` and `total_ms`.
Skipped stages report zero. Model request times include retries, with attempted
model IDs in order in `extract_models` and `translate_models`. Total time also
includes authorization, upload, parsing and response handling. The timing log
omits credentials, user identifiers, images and receipt text.

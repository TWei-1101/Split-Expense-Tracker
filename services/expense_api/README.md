# 記帳 MCP 服務

Node 24.12 以上。服務在 `/mcp` 提供無狀態的 Streamable HTTP，每次請求使用該 agent 的 Bearer token。它透過 Firebase Admin 讀寫 App 的帳本資料。帳本必須同時在該 agent 的允許清單中，且其設定的 UID 仍是帳本成員。

## 工具

| 工具 | 參數與行為 |
| --- | --- |
| `quick_add` | `text`、`idempotencyKey`。例如 `廷瑋 午餐 12000` 使用預設份數，`廷瑋 郁軒2 郁傑0 晚餐 30000` 只覆寫該筆費用的分攤份數。 |
| `add_expense` | `payer`、`description`、`amount`、`idempotencyKey`，可帶 `shareOverrides: [{member, shares}]`。姓名或品項含空白或數字而容易與快速語法混淆時，請用此工具。 |
| `list_books` | 列出授權帳本的 ID、名稱與最近支出時間。 |
| `list_members` | 可指定 `book`。列出成員的顯示名稱與預設份數。 |
| `list_expenses` | 可指定 `book`、`cursor` 與 `limit`（預設 50，最多 200）。 |
| `get_settlement` | 可指定 `book`。讀完整本帳本，回傳每位成員的 TWD 結餘與建議轉帳。 |
| `update_expense` | 指定支出 `id`、新的 `idempotencyKey` 與要修改的欄位。只能修改同 agent 透過 API 建立的一般支出。 |
| `undo_expense` | 指定支出 `id`。由原 agent 把自己建立的支出移到 App 的回收桶，可在 App 還原。 |

兩個新增工具接受可選的 `book`（ID 或完整名稱）、`currency`、`category`（`food`、`transport`、`lodging`、`other`）與 `force`。姓名須符合 App 的顯示名稱，同名時會要求先釐清。省略 `book` 時會選擇最後一筆非結清支出時間最近的授權帳本。多本並列或都沒有支出時需指定帳本；只有一本可選時可直接記帳。省略 `currency` 時沿用選定帳本最近一筆非結清支出的幣別，空帳本使用 TWD。

匯率使用 App 的 Frankfurter TWD 報價、倒數換算與硬編碼備援。成功取得匯率後快取一小時。刷新失敗時使用最近成功的匯率快取，並於一分鐘後允許重試。快取在設定檔旁的 `.rates.json` 檔，權限為 600。

每一筆新的寫入請求須使用獨立的 `idempotencyKey`（例如 UUID），網路逾時重試時沿用原 key 與參數。回傳 `already_recorded` 或 `already_undone` 會帶原支出 ID 與帳本。若回傳 `POSSIBLE_DUPLICATE`，先請使用者核對候選支出，再以回傳的帳本 ID、原 key 與 `force: true` 送出。相同 key 若已用於不同支出，回傳 `IDEMPOTENCY_CONFLICT`。撤銷後要新增另一筆支出時請用新 key。服務需保留 `artifacts/{appId}/expense-api-operations`，其中包含防重送與撤銷所需的紀錄，App 不需存取此集合。

## 讀取結算與分頁

`get_settlement` 回傳 `book: {id,name}`、`members: [{id,name}]`、`balances: [{memberId,name,balance}]`、`settlements: [{from,fromName,to,toName,amount}]`、`expenseCount` 與 `currency: "TWD"`。正結餘代表應收，負結餘代表應付。一般支出與已結清轉帳均讀入 App 的共用函式，各自付款與退稅的處理也沿用 App。舊支出若缺存檔匯率，兩端使用各自的匯率快取與 App 預設值。

`list_expenses` 回傳 `{book, expenses, nextCursor, totalCount}`。每筆保留原欄位，另外提供 `amountInTWD`、`exchangeRate`、`shares`、`customSplits`、`payers`、`category`、`isSettlement`、`createdBy`、`source`、`receiptDiscounts` 與存在時的 `items`。付款人及分攤鍵使用成員 ID。

下一頁傳入上一頁的 `nextCursor`，直到回傳 `null`。順序依時間及 ID 降冪，無日期舊紀錄排最後。游標固定起始帳本，若同時指定 `book`，須是同一本。每頁的 `totalCount` 是當次讀取的筆數。新資料若排在目前游標前面，從第一頁重新讀取即可看到。分頁與總筆數使用同一份帳本快照，以涵蓋沒有日期的舊支出。

## 修改支出

`update_expense` 接受 `description`、`amount`、`currency`、`payer`、`shareOverrides`、`category` 與確認疑似重複用的 `force`。`shareOverrides` 疊加到本筆目前的份數，設為 0 可取消該成員分攤。其他未提供的欄位保留原值。未改幣別時沿用原匯率。成功寫入 `updatedBy`、`updatedAt`，重送同一個操作回傳 `already_updated`。具共同付款、品項分帳、收據或退稅明細的支出如需修改會影響這些明細的金額或分攤，請在 App 編輯。

## Mac mini 設定與部署

1. 在服務的 checkout 執行 `cd services/expense_api && npm ci --omit=dev`。服務會從同一 checkout 載入 App 的共用模組。
2. 在 checkout 外建立服務目錄，設定目錄權限 700、設定與每個 agent 的 token 檔權限 600，檔案須由服務帳號擁有。用 `umask 077`，每個 agent 各執行一次 `openssl rand -hex 32 > /absolute/private/path/AGENT.token`。將檔案路徑填入設定，將 token 透過安全管道配置到對應 client。
3. 將 `EXPENSE_API_CONFIG` 設為下列 JSON 的絕對路徑。`GOOGLE_APPLICATION_CREDENTIALS` 設為 OCR 服務使用的既有 service account JSON 路徑。該服務帳號需具備目標專案的 Firestore 讀寫權限，以及公共暱稱缺少時讀取 Firebase Auth 使用者資料的權限。`projectId` 與 `appId` 分別對應 App 的 Firebase 專案與 `artifacts/{appId}` 命名空間。
4. 使用指定的私人 IPv4 位址與 TLS 憑證。憑證須符合連線使用的 IP 或 DNS 名稱，client 須信任其簽發者。防火牆僅開放受信任的區網 client。若透過受信任的本機 HTTPS proxy 提供服務，可配置 loopback HTTP，並讓 proxy 保留允許的 Host。CLI client 通常不送 Origin；只有確有需要的瀏覽器來源才加入 `allowedOrigins`。
5. 建立 `~/Library/LaunchAgents/com.example.expense-api.plist`。設定 `Label` 為 `com.example.expense-api`，`ProgramArguments` 為支援版本的 Node 絕對路徑和 `server.js` 絕對路徑，`WorkingDirectory` 為此服務目錄。`EnvironmentVariables` 包含上面兩個路徑，可加 `KeepAlive`，並將 `StandardOutPath`、`StandardErrorPath` 指向服務帳號的私人日誌目錄。設定完成後，部署人員可用 `launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.example.expense-api.plist` 啟動，並以 `launchctl print "gui/$(id -u)/com.example.expense-api"` 檢查狀態。更新設定或 token 後重新載入服務。

```json
{
  "host": "192.168.0.10",
  "port": 8789,
  "projectId": "YOUR_FIREBASE_PROJECT_ID",
  "appId": "YOUR_APP_ID",
  "allowedHosts": ["expenses.example.internal:8789"],
  "tls": {
    "certFile": "/absolute/private/path/server.crt",
    "keyFile": "/absolute/private/path/server.key"
  },
  "agents": {
    "codex": {
      "uid": "YOUR_FIREBASE_UID",
      "bookIds": ["ALLOWED_BOOK_ID"],
      "tokenFile": "/absolute/private/path/codex.token"
    }
  }
}
```

## MCP 連線

Client 選擇 Streamable HTTP，URL 為 `https://expenses.example.internal:8789/mcp`，每個請求附上 `Authorization: Bearer <agent token>`。例如在 Codex 的執行環境設定 `EXPENSE_API_TOKEN` 後，註冊連線如下。

```sh
codex mcp add split-expense --url https://expenses.example.internal:8789/mcp --bearer-token-env-var EXPENSE_API_TOKEN
```

初次連線呼叫 `list_books` 確認授權範圍。支出回傳包含帳本與 ID，需撤銷時使用該 ID。服務日誌只記錄啟動或錯誤類別，請將 token、設定檔與 service account JSON 保存在 checkout 外。

## 本機驗證

在 repo 根目錄先執行 `npm ci`，再於 `services/expense_api` 執行 `npm ci && npm test`。測試以記憶體 store 執行，並使用官方 MCP client 連到 loopback 的測試 server。可用 `npx playwright-core install chromium` 安裝瀏覽器，再執行 `npm run test:browser`，會用測試 store 產生的支出載入實際 App，Firestore 與 Auth 都由 mock 提供。兩組測試都不使用 service account 或連線正式 Firestore。

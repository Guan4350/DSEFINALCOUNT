# 錯題／筆記庫（Firebase Auth + Firestore metadata + Cloudflare R2）

這份文件說明 Dashboard 的獨立錯題／筆記庫模組：檔案如何私有存放、如何預簽 URL、如何查詢 R2 用量，以及用量門檻如何阻止自動扣費。

> 原有倒數、打卡、晚間復盤與天氣卡片不屬於這個模組，沒有被修改。

## 架構

```text
Browser
  ├─ Firebase Auth ID token ──► Worker /api/library/*
  ├─ Firestore onSnapshot ───► users/{uid}/library/*（只讀自己的）
  └─ PUT / GET signed URL ───► Worker ──► R2 binding
                                      └─ Firestore Admin REST（Worker 寫 metadata）
```

- **登入**：繼續使用 Firebase Auth（Google / Email 均可）。
- **中繼資料**：Firestore `users/{uid}/library/{recordId}`。
- **檔案**：Cloudflare R2，key 為 `users/{uid}/library/{recordId}.{ext}`；PDF 封面快取為 `users/{uid}/library/{recordId}.thumb-auto`（自動）或 `.thumb-manual`（手動）。
- **權限**：所有 R2 簽名、上傳、讀取、刪除都由 Worker 先驗證 Firebase ID token（上傳／讀取 signed URL 則驗證短效 token），然後檢查 key 是否位於自己的 `users/{uid}/library/` 之下。
- **不使用 Firebase Storage**。

## Firestore 欄位

```text
users/{uid}/library/{recordId}
  userId, subjectId, subjectName, uploadDate (YYYY-MM-DD),
  title, tags[], notes, r2Key, fileType (image|pdf),
  fileName, contentType, sizeBytes, width?, height?,
  thumbnailKey?, thumbnailContentType?, thumbnailSizeBytes?,
  thumbnailUpdatedAt?, thumbnailSource?(pdf-first-page|manual),
  createdAt, updatedAt
```

`firestore.rules` 只允許 owner 讀取；所有寫入由 Worker 以服務帳號完成。直接從前端刪除 Firestore metadata 會讓 R2 檔案變成孤兒，所以前端不允許寫入。

## 上傳流程

1. 前端檢查目前 Worker 用量；若用量讀取失敗或已達門檻，直接攔截（fail closed）。
2. 圖片先在瀏覽器壓縮：長邊最多 2400px、WebP 起始 quality 0.92、目標 ≤2 MB、硬上限 5 MB；以文字清晰為優先，只在超過目標時逐步降低 quality 或尺寸。PDF 不壓縮、不改內容，直接上傳原檔（上限 30 MB）。
3. 前端呼叫 `POST /api/library/presign-upload`，Worker 再讀一次 R2 用量並驗證 metadata / 檔案大小，簽發 **1 小時** 有效的上傳 URL。
4. 前端 `PUT` 檔案到該 URL。Worker 在實際寫入前 **再次** 讀 R2 用量，檢查 `usedBytes + actualBytes <= threshold`，並驗證 magic bytes（PDF / WebP / JPEG / PNG）。
5. Worker 寫入 R2，然後寫 Firestore metadata。若 Firestore 寫入失敗，會刪除剛寫入的 R2 物件，避免孤兒檔。
6. Firestore `onSnapshot` 讓列表即時出現新紀錄。

移除舊版「每日最多 8 張」限制；可一次選取多個圖片／PDF。批量上傳時共用科目、標籤、備註與標題前綴，標題會自動附加檔名。

## PDF 卡片封面快取

- PDF 上傳成功後，前端用 `pdfjs-dist` 在瀏覽器把**第一頁**渲染成小封面；PDF 本身仍是原始檔。
- 封面長邊最多 640px，目標 ≤220 KB，硬上限 512 KB，使用 WebP（不支援時用 JPEG）。
- 封面存入 R2 的使用者路徑：自動封面 `{recordId}.thumb-auto`、手動封面 `{recordId}.thumb-manual`（舊版 `.thumb` 仍相容）；`thumbnailKey`、`thumbnailContentType`、`thumbnailSizeBytes`、`thumbnailUpdatedAt`、`thumbnailSource` 寫入同一筆 Firestore metadata。
- 自動與手動使用獨立 key，避免併發時互相覆蓋；手動封面優先。已存在手動封面時，Worker 會拒絕自動封面；自動封面更新另以 Firestore `updateTime` precondition 防止覆蓋較新的手動設定。
- 列表頁只讀取已快取的封面；PDF.js 只用動態 import，圖片／已快取封面不會觸發 PDF 解析。
- 舊 PDF 如果還沒有封面，列表會背景補生成一次（每次簽名仍受用量閘門限制）；解析失敗就保留 PDF 圖示。
- 卡片和完整預覽都可按「設封面／換封面」手動上傳圖片取代封面；手動封面有較高優先權。
- 封面更新與主檔共用同一套 owner 路徑、簽名 URL、刪除與 9 GiB 用量檢查；刪除主檔時會同時刪除所有封面 key variants。

## 共用科目清單

自訂科目不再只存在單一裝置的 localStorage：

- 自訂科目保存在 Firestore `users/{uid}/meta/subjects`（內建核心科目仍在程式中）。
- 桌面與移動端登入後都讀取同一份文件，前端用同一個 `data.subjects` 來源渲染所有選單。
- 第一次遇到沒有該文件但有本機自訂科目時，會自動把本機自訂科目上傳，避免舊電腦科目消失。
- 刪除自訂科目會同步更新該文件；空陣列代表使用者刻意沒有自訂科目，和「尚未同步」不同。
- 錯題庫的上傳／篩選選單照原本順序顯示核心科目，並把「選修科」作為 `<optgroup>` 分類標籤；使用者自訂的物理、化學、生物、M2 等會列在下面。

## 預覽、下載、刪除

- 預覽：`POST /api/library/sign-read` 取得 1 小時 URL，圖片以 `<img>`、PDF 以 Lector PDFium engine（tile 渲染 + HTTP Range）內嵌顯示；engine 無法啟動時自動退回同一個 URL 的 `<iframe>`。圖片與 PDF 快取封面的列表縮圖 URL 每 45 分鐘重新簽發。
- 完整預覽的預簽 URL 會快取約 55 分鐘；列表載入時會預簽最近 12 個 PDF，桌面 hover PDF 卡片時亦會先行簽名，之後點擊可直接使用快取，不必再等一次簽名請求。
- 移動端／iPad 的預覽 modal 會保留 safe-area padding 與外圍 margin（背景頁面仍可見），header／footer 固定、內容區可滾動；圖片支援雙指縮放及放大後單指拖動，PDF engine 內建雙指縮放、拖動及 fit-page。iPhone 的 topbar／sidebar 會避開 `safe-area-inset-top`。
- 移動端在 PDF 首次繪製前會先顯示已快取的卡片封面及「正在載入 PDF…」，engine 首次 `painted` 後再取代；engine 失敗時退回 iframe。桌面 modal 版面保持原本外觀。
- Worker 的檔案 route 對一般 GET 只用一次 R2 `get`（不再先 `head`），Range 亦以同一個 `get` 回傳實際 range 與 Content-Range；成功回應會帶 CORS 與 `Content-Encoding: identity`，供跨網域的 Range PDF engine 使用。
- 下載：同一 API 加上 `download: true`，Worker 回傳 `Content-Disposition: attachment`。
- 刪除：`DELETE /api/library/records/{recordId}`，先驗 owner 與 key 前綴，再刪 R2 物件，最後刪 Firestore metadata。
- 所有 URL 都是 Worker 簽發的短效 HS256 JWT；**沒有** 永久公開連結，也不需要把 R2 bucket 設成公開。
- PDF 預覽使用 `@anaralabs/lector-engine`：PDFium WASM workers 以 512px tiles 繪製、WebGL2 compositor（無 GPU 時 Canvas 2D）、HTTP Range 分段讀取、按 devicePixelRatio 保持文字與掃描試卷清晰；預設 `fit-page`。
- 有 PDF 的錯題庫頁會在背景預熱 PDFium workers（500ms 後，沒有 PDF 不會下載）；首次開啟預覽可省去 WASM 編譯與 worker boot。頁面 unmount 時會清走未被 viewer 認領的 standby workers。

## 用量與停止上傳

| 項目 | 值 |
| --- | --- |
| R2 免費額度基準 | 10 GiB |
| 警告 | 8 GiB（80%） |
| 停止新增上傳 | 9 GiB（90%，可用 `R2_UPLOAD_THRESHOLD_BYTES` 調低，但不能高於 10 GiB） |
| 查詢方式 | Worker 用 R2 binding 的 `list()` 分頁加總全部物件大小 |
| 更新頻率 | 前端每 60 秒、頁面重新聚焦或手動按「立即更新」 |
| 到達門檻後 | 只封鎖新上傳；預覽、下載、刪除、Firestore 讀取全部保留 |

檢查層級：

1. 前端在上傳前讀 `/api/library/usage`，以 `usedBytes + file.size <= threshold` 攔截。
2. Worker 在簽名請求（`presign-upload`）二次核對用量。
3. Worker 在 signed URL 實際 `PUT` 時再核對一次實際位元組數。

任何一層發現用量已達門檻、無法完整列出用量或用量查詢失敗，都會拒絕新增上傳。已存在的檔案不受影響。

### 併發與安全邊界

R2 沒有交易型配額，兩個同時進行的上傳理論上可以在最後一個檢查之後一起越過閾值。因此預設停止點是 9 GiB，而不是 10 GiB，留出 1 GiB 緩衝。若你調整 `R2_UPLOAD_THRESHOLD_BYTES`，請保留足夠緩衝。

`list()` 最多分頁 40 頁（4 萬物件，保留免費方案 subrequest 餘量）；若未能完整列出，Worker 會把用量標記為 `complete: false` 並停止上傳，而不是假設還有空間。

## 錯誤碼

Worker 回傳 `{ "error": { "code": "...", "message": "..." } }`，前端顯示對應中文訊息：

| code | 情境 |
| --- | --- |
| `UNAUTHENTICATED` | 未登入或 Firebase ID token 無效 |
| `PERMISSION_DENIED` | key 不屬於自己的 `users/{uid}/library/`、用途不符 |
| `STORAGE_FULL` | R2 用量已達／本次上傳（含 PDF 封面）會超過安全閾值 |
| `FILE_TOO_LARGE` | 圖片 >5 MB、PDF >30 MB、封面 >512 KB |
| `UNSUPPORTED_FILE` | 非圖片／PDF／封面，或 magic bytes 不符 |
| `R2_ERROR` | R2 list / get / put / delete 失敗 |
| `USAGE_UNAVAILABLE` | 無法完整讀取 R2 用量 |
| `METADATA_ERROR` | Firestore metadata 讀寫失敗 |
| `URL_EXPIRED` | 1 小時預簽 URL 過期或簽名無效 |
| `NOT_FOUND` | metadata 或 R2 物件不存在 |
| `ALREADY_EXISTS` | 上傳 URL 已被使用；或自動 PDF 封面被已存在的手動封面拒絕 |
| `CONFIG_ERROR` | 缺少 R2 binding / 簽名 secret |
| `INVALID_REQUEST` | JSON、日期、檔案大小或 Range 格式錯誤 |

## API

| Method | Path | 驗證 | 用途 |
| --- | --- | --- | --- |
| GET | `/api/library/usage` | Firebase | 回傳 bucket 用量、門檻、是否停止上傳 |
| POST | `/api/library/presign-upload` | Firebase | 驗證用量並簽發 1 小時上傳 URL |
| PUT | `/api/library/upload?token=...` | signed token | 寫入 R2 並建立 Firestore metadata |
| POST | `/api/library/records/{recordId}/thumbnail/presign` | Firebase | 檢查 owner／用量並簽發封面更新 URL |
| PUT | `/api/library/thumbnail/upload?token=...` | signed token | 寫入 R2 封面並更新 Firestore metadata |
| POST | `/api/library/sign-read` | Firebase | 批量簽發預覽／下載 URL（最多 100 個） |
| GET | `/api/library/file?token=...` | signed token | 串流 R2 檔案，支援 Range |
| DELETE | `/api/library/records/{recordId}` | Firebase | 刪除自己的 R2 檔與 Firestore metadata |

## 部署

```bash
cd worker
npx wrangler r2 bucket create dsefinalcount-library
npx wrangler secret put LIBRARY_URL_SECRET
npx wrangler secret put FIREBASE_SERVICE_ACCOUNT
npx wrangler deploy
```

- 若使用其他 bucket 名稱，修改 `worker/wrangler.toml` 的 `[[r2_buckets]]`。
- 前端需要 `VITE_LIBRARY_WORKER_URL`（公開 Worker 原點，不要加結尾 `/`）。
- 把同一個 Worker 原點加入 `wrangler.toml` 的 `APP_ORIGIN`（必要時用逗號分隔多個 origin），否則瀏覽器 CORS 會被拒。
- 重新發布 `firestore.rules`（`meta/subjects` 與圖書館規則都需要）。
- 前端 build 前需要 `pnpm install`（新增 `pdfjs-dist` 依賴）。
- `LIBRARY_URL_SECRET` 專用；未設定時 Worker 會 fallback 到 `STATE_SECRET`。建議仍設定獨立 secret。
- **不要** 為這個 bucket 開啟 R2 公開 `r2.dev` 或公開 custom domain。

### 控制台預算告警（建議）

在 Cloudflare Dashboard → **Billing → Budgets & alerts** 設定預算告警，例如每月金額上限或用量通知。這是第二重提醒；程式本身不依賴 Cloudflare 原生計費攔截，而是以 Worker 內的 9 GiB 門檻在寫入前停止。

## 已知取捨

- 舊版本地 `localStorage` 錯題相簿資料不會自動搬到 R2；它們仍保留在備份 JSON 的 `images` 欄位，但新頁面不顯示。需要的話，可在之後加一次性遷移工具。
- 用量查詢會列出整個 bucket；若 bucket 也存放其他應用資料，該用量會一起計入（這是保守做法，避免低估）。
- 每次上傳前後各一次 R2 `list()`，是為了免費額度安全而刻意付出的少量讀取成本。
- R2 免費方案另有 Class A 操作上限（約每月 100 萬次）；`list()` 屬於 Class A，因此前端用量輪詢刻意設為 60 秒，且只在頁面可見時進行。大量使用者同時長時間開啟此頁時，仍應在 Cloudflare 控制台觀察操作次數。
- PDF.js 只在需要生成 PDF 封面時動態載入；首次補生成舊 PDF 封面會下載該 PDF 一次，完成後只讀取小封面。

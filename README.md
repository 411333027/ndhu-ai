# 東華問答站（Cloudflare 版）

國立東華大學學生互助的校園問答網站。**不用登入就能匿名提問**，AI 助理會依官網資料自動回覆，同學可以補充、投票、選出最佳解答。另有處室資訊、59 項官網辦事指南與在校生常用系統。

## 檔案結構

| 檔案 | 說明 |
| --- | --- |
| `index.html` | 網站頁面 |
| `data.json` | 處室資訊、辦事指南、常用系統（網頁和 AI 共用，要更新資料改這個檔） |
| `worker.js` | 後端程式：問答 API、AI 自動回覆、發文頻率限制、管理員權限 |
| `wrangler.toml` | Cloudflare 設定（資料庫 ID、AI 模型、提問上限） |
| `package.json` | 部署工具設定 |
| `.assetsignore` | 讓後端程式與設定檔不會被當成網頁公開 |

資料表會在第一次有人使用時自動建立，不用手動跑 SQL。

## 部署步驟

### 1. 註冊 Cloudflare
到 https://dash.cloudflare.com/sign-up 免費註冊並驗證 e-mail。

### 2. 建立 D1 資料庫
1. 左側選單 **Storage & databases → D1 SQL database**，按 **Create database**。
2. 名稱填 `ndhu-qa`，按 **Create**。
3. 在資料庫頁面複製 **Database ID**（一串英數字）。

### 3. 把資料庫 ID 填進 GitHub
1. 在 GitHub repo 打開 `wrangler.toml`，按右上角鉛筆圖示編輯。
2. 把 `database_id = "請貼上你的D1資料庫ID"` 引號裡的文字換成剛剛複製的 ID。
3. 按 **Commit changes**。

### 4. 部署網站
1. Cloudflare 左側選單 **Compute (Workers) → Workers & Pages**，按 **Create**。
2. 選 **Import a repository**，第一次會要求連接 GitHub，授權後選 `ndhu-ai`。
3. 專案名稱保持 `ndhu-ai`（要和 `wrangler.toml` 的 `name` 一樣），其他用預設值，按 **Deploy**。
4. 完成後會得到網址：`https://ndhu-ai.你的子網域.workers.dev`

之後每次在 GitHub 修改檔案並 commit，Cloudflare 都會自動重新部署。

### 5. 設定管理員密碼
1. Workers & Pages → `ndhu-ai` → **Settings → Variables and Secrets** → **Add**。
2. Type 選 **Secret**，Name 填 `ADMIN_PASSWORD`，Value 填你自己的密碼，按 **Deploy**。
3. 在網站最下方點「管理員登入」輸入這個密碼，就能看到全部問題並刪除不當內容。

### 6. 調整提問上限（可選）
為了防止灌水，同一個網路每小時最多發 5 則問題，超過會請對方一小時後再試；回答不限制。要調整就編輯 `wrangler.toml` 的 `MAX_QUESTIONS_PER_HOUR`，改成 `"0"` 代表不限制。

> 注意：宿舍或校園網路可能很多人共用同一個對外 IP，如果常有同學反映被擋，可以把上限調高。

## AI 免費額度

AI 使用 Cloudflare Workers AI（預設模型 `@cf/meta/llama-3.3-70b-instruct-fp8-fast`），免費方案每天有固定額度，一般校內使用量通常夠用；超過當天額度時 AI 回覆會失敗，問題頁會出現「請 AI 助理回答」按鈕讓人稍後重試。要暫停 AI，把 `wrangler.toml` 的 `AI_ENABLED` 改成 `"false"`。

AI 只會根據 `public/data.json` 裡的資料回答，回答中不在資料裡的網址會被自動移除。

## 使用說明

- **提問、回答**：不用登入，全部匿名；同一個網路每小時最多提問 5 則，回答不限。
- **自己的提問**：瀏覽器會記住你在這台裝置問過的問題，提問者可選最佳解答、刪除自己的問題（網站上不另外列出「我的提問」）。
- **搜尋＋提問合一**：首頁和校園問答只有一個輸入框，打字先列出辦事指南與相關問答，最下面可「用這句話提問」；連按兩下 Enter 送出。
- **意見箱**：導覽列的「意見箱」可以匿名向管理員反映建議、優缺點（同一個網路每小時最多 5 則，可用 `MAX_SUGGESTIONS_PER_HOUR` 調整）。管理員登入後，在同一頁下方查看、標記已處理或刪除。
- **投票**：每則回答同一個網路與瀏覽器只能投一次。
- **AI 回饋**：每則 AI 回覆下方會問「有幫助嗎？」，選「沒幫助」可勾選原因（答非所問、資訊錯誤或過時、不夠詳細、連結打不開、沒說要找哪個單位、其他）並補充說明。
- **管理員**：可看全部問題、刪除任何問題或回答、替提問者選最佳解答；「AI 回饋」分頁列出所有「沒幫助」的回饋與滿意度統計，可前往問題以「管理員」身分補充正確答案，處理完標記「已處理」。若是官網資料錯誤或缺漏，請更新 `data.json`。

## 資料來源

辦事指南與處室資訊整理自國立東華大學各單位官網（2026 年 12 月）。日期、金額、規定請以學校最新公告為準。本站為學生互助平台，不是學校官方網站。

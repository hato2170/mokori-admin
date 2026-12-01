# mokori-admin

もこりの管理サイト。**mokori01 が落ちていても「緊急お知らせ」を出せる**ことと、**学校などからコードを直してデプロイできる**ことを目的にしています。

- 公開URL: `https://mokori-admin.onrender.com`（Render Web Service / Free）
- 認証: 「かも」のアカウント（下の3段構え）

## ログインの3段構え（2026-12-02）

以前は `mokori01` の `/api/login` だけを呼んでいたため、本体が落ちているとき（＝まさに緊急お知らせを出したいとき）にログインできませんでした。いまは次の順で試します。

1. `MOKORI_BASE`（`mokori01`）→ 失敗・タイムアウト・5xx のときだけ次へ
2. `MOKORI_MIRRORS`（既定 `mokori02` → `filterexit`）
3. それも全滅なら、このサイト自身が **Firestore の `users/{uid}.passwordHash`（bcrypt）を直接照合**（`FIREBASE_SERVICE_ACCOUNT` が必要）

- 管理者の判定は **uid のみ**（`KAMO_ADMIN_UID` + `ADMIN_UIDS`）。名前では判定しません。
- 管理者以外のUIDは **403**、パスワード違いは **401**。
- 同じ相手・同じ名前で10分に10回失敗すると **429**（`Retry-After` つき）。
- 全角英数・前後の空白で打ってしまったパスワードも本体と同じ規則で救済します。
- 直接認証でログインした場合も、IDトークンを作れるときは作っておくので、本体が戻ればそのまま全機能の中継が使えます。
- 最後の砦の直接認証が使えるかは `GET /api/health` の `auth.direct` で分かります。

## できること

| 機能 | 本体が生きている | 本体が落ちている |
| --- | --- | --- |
| ログイン | ○ | ○（予備 → 直接認証） |
| 緊急お知らせ（青/黄/赤・本文・ON/OFF） | ○ | ○（このサイト単体で保存・配信） |
| 稼働状況の確認 | ○ | ○（どの候補が落ちているか分かる） |
| 全機能の管理画面（`/full`） | ○ | ×（本体の管理画面なので） |
| コード編集＆デプロイ | ○ | ○（GitHub直なので本体に依存しない） |

## 緊急お知らせ

- `GET /api/notice` … **CORS 全許可**。誰でも読めます（公開情報だけ）。
- `POST /api/notice` … 管理者のみ。
- 保存先は ①このサーバーのメモリ ②`/tmp/notice.json` ③GitHub `notice.json` の3段。GitHubに残るので再起動でも消えません。

返す形:

```json
{ "ok": true, "active": true, "level": "down", "message": "…", "title": "…", "updatedAt": "2026-11-30T23:00:00.000Z", "source": "mokori-admin" }
```

`level` は `info`（青）/ `warn`（黄）/ `down`（赤）。

mokori01 側は `GET /api/notice` でこのサイトを代理取得（2.5秒タイムアウト・15秒キャッシュ）し、
`status.html` とオフライン画面、Service Worker がそれを使います。

## コード編集（GitHub）

1. タブ「💻 コード編集」→ リポジトリを選ぶ
2. フォルダをたどってファイルを開く（html/css/js/json/md/txt/yml/svg など）
3. 直して、コミットメッセージを入れて「保存してデプロイ」
4. GitHub にコミット → Render の Auto-Deploy が動いて反映

### 必要な環境変数

| 名前 | 説明 |
| --- | --- |
| `GITHUB_TOKEN` | **必須（コード編集を使う場合）**。Fine-grained token で対象リポジトリの `Contents: Read and write` を許可。`gh auth token` の値でも可。ブラウザには出しません |
| `GITHUB_REPOS` | 編集できるリポジトリ（カンマ区切り）。既定 `mokori,myyajuu,radiation-quiz,mokori-admin` |
| `MOKORI_BASE` | 本体のURL。既定 `https://mokori01.onrender.com` |
| `MOKORI_MIRRORS` | ログイン・中継の予備（カンマ区切り・先頭から順）。既定 `https://mokori02.onrender.com,https://filterexit.onrender.com`。空文字で予備なし |
| `FIREBASE_SERVICE_ACCOUNT` | **本体が全滅したときの直接認証に必要**。`mokori01` と同じサービスアカウントJSON。未設定なら従来通り503 |
| `ADMIN_UIDS` | （任意）かも以外に管理者にする uid（カンマ区切り） |
| `SESSION_SECRET` | ログインCookieの署名。未設定なら起動ごとに変わります（＝再起動で再ログイン） |
| `MOKORI_FIREBASE_API_KEY` | mokori01 の Firebase Web APIキー（公開情報）。通常は既定値のままでOK |
| `NOTICE_FILE` | お知らせの保存先。既定 `/tmp/mokori-admin-notice.json` |

## ローカルで動かす

```bash
npm install
GITHUB_TOKEN=... SESSION_SECRET=dev node server.js
# http://localhost:10000
```

## テスト

```bash
npm test
```

- `tests/direct-auth.test.js` … 直接認証（管理者OK / パスワード違い401 / 管理者以外403 / 全角救済 / 予約キー / DB不通）、予備の順番と打ち切りを偽DB・偽fetchで検証（本物のFirestoreには触れない）
- `tests/smoke.test.js` … サーバーを起動して `/api/health`・お知らせ・コード編集の401・本体停止時の503・予備へのフォールバック・429 を実HTTPで検証

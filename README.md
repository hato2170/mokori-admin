# mokori-admin

もこりの管理サイト。**mokori01 が落ちていても「緊急お知らせ」を出せる**ことと、**学校などからコードを直してデプロイできる**ことを目的にしています。

- 公開URL: `https://mokori-admin.onrender.com`（Render Web Service / Free）
- 認証: 「かも」のアカウント（mokori01 の `/api/login` で本人確認）

## できること

| 機能 | mokori01 が生きている | mokori01 が落ちている |
| --- | --- | --- |
| 緊急お知らせ（青/黄/赤・本文・ON/OFF） | ○ | ○（このサイト単体で保存・配信） |
| 稼働状況の確認 | ○ | ○（落ちていることが分かる） |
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

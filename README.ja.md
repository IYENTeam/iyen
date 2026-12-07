[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

# Iyen — upstream Pi ランタイム

Iyen のメッセンジャーリードとワーカーレーンは upstream Pi で実行し、
Herdr Core (`hc`) で管理します。サービスは正確なマシン・端末・セッションと
永続メール状態を管理します。待機状態や受信 ACK は配信・作業完了の証拠ではありません。

## クイックスタート

1 台のマシンをオペレーターにします。サービス、Pi リード、Slack 接続はすべてこのマシンで動きます。
以下の手順は新しい Linux マシンで最初から最後まで実行して確認済みです。

### 1. 前提

git、Python 3、npm 付きの Node.js、[Herdr Core](https://herdr.dev/core/)（`hc` または `herdr-core`）。
bun と upstream Pi はインストーラーが入れます。

### 2. インストール

```sh
curl -fsSL https://raw.githubusercontent.com/changeroa/iyen/main/install.sh | bash
# またはクローンしたリポジトリで: bash install.sh
```

リポジトリを `~/.dori/src` に取得し、スキルを `~/.agents/skills` にリンクし、`iyen` CLI を
`~/.bun/bin` に入れます。upstream Pi 1.8.0 は `~/.local/share/iyen/upstream-pi` に別途入れるので、
PATH 上の `pi`（SenPI/OMO など）は使いません。`~/.config/iyen/pi.json` はない場合だけ作成します。
新しいシェルを開いて確認します:

```sh
iyen doctor   # "ok": true なら正常
```

### 3. モデルプロバイダーにログイン

```sh
~/.local/share/iyen/upstream-pi/node_modules/.bin/pi
# Pi の中で: /login → プロバイダー選択 → ログイン完了 → /quit
```

ブラウザのないマシンでは "Copy code login" を選び、表示されたコードを貼り付けます。Claude の
サブスクリプションを Pi のようなサードパーティのハーネスで使うと、プランの上限ではなく Claude の
extra usage からトークン単位で課金されると Pi が表示します。

### 4. メッセンジャーボットを作成

接続するメッセンジャーを 1 つ以上選び、それぞれボットを作ってトークンと自分のユーザー ID を
用意します（[メッセンジャー別の詳細](skills/dori-mode/references/setup.md#messengers)）。

- **Slack:** <https://api.slack.com/apps> → **Create New App** → **Paste a manifest** に [`slack-app-manifest.json`](skills/dori-mode/references/slack-app-manifest.json)
  を貼り付け → **Install**。Bot User OAuth Token（`xoxb-`）をコピー。Basic Information →
  App-Level Tokens で `connections:write` のトークン（`xapp-`）を生成。自分の ID: プロフィール → ⋯ → メンバー ID をコピー。
- **Telegram:** @BotFather に `/newbot` を送りトークンをコピー。グループの会話も受け取るなら
  `/setprivacy` → Disable。自分の ID: @userinfobot にメッセージ。新しいボットにも一度メッセージを送ります。
- **Discord:** <https://discord.com/developers/applications> → New Application → Bot でトークンを
  再発行してコピーし、**Message Content Intent** を有効化。OAuth2 → URL Generator で `bot` と
  View Channels、Send Messages、Read Message History、Add Reactions を選び、URL からサーバーに招待。
  自分の ID: 開発者モード → 自分を右クリック → ユーザー ID をコピー。

### 5. 接続

トークンは標準入力から保存します（`~/.config/iyen/secrets.env`、権限 600）。次にメッセンジャーを
接続します。`iyen setup` はトークンを確認して設定を書き込み、`--greeting` を付けるとボットから
最初のメッセージが届きます。

```sh
printf %s 'xoxb-...' | iyen setup secret --name DORI_SLACK_TOKEN
printf %s 'xapp-...' | iyen setup secret --name DORI_SLACK_APP_TOKEN
iyen setup slack --owner U0123456789 --greeting "こんにちは、Iyen です。接続しました。"

printf %s '123:ABC...' | iyen setup secret --name DORI_TELEGRAM_TOKEN
iyen setup telegram --owner 123456789

printf %s 'MTIz...' | iyen setup secret --name DORI_DISCORD_TOKEN
iyen setup discord --owner 123456789012345678
```

Iyen が普段の会話を文脈として追うチャンネルは `--ambient チャンネルID`（複数可）、オーナー以外とも
会話させるなら `--guests` を指定します。Iyen は自分宛てのメッセージを受け取ると 👀 リアクションを付け、Slack では ambient チャンネルから受け取ったオーナーのメッセージにも付けます。

### 6. 起動とテスト

```sh
# ターミナル 1: サービス（hc ターミナルやプロセス管理で常駐）
iyen serve

# ターミナル 2: リードを起動して確認
iyen pi --model MODEL --effort low --cwd ~/iyen-work
iyen health   # target.verified true、delivery "ready"、すべての ingress が "running" なら正常
```

ボットに DM を送るとリードが同じスレッドで返信します。止めるときはリードの hc ターミナルを先に終了し、
次に `iyen serve` を止めます。

### トラブルシューティング

- `iyen health` で ingress が `failed`: そのアダプターを直接実行してエラーを確認します
  （例: `iyen ingress telegram`、Ctrl+C で終了）。
- hc ターミナルで `env: 'bun': No such file or directory`: bun のインストール前に hc サーバーが
  起動していました。PATH を明示する（`hc run -- env PATH="$PATH" iyen serve`）か hc を再起動します。
- `Managed Pi launch outcome unknown`: 前回の起動がホストターミナルを残しています。削除せずに
  同じ引数で `iyen pi` を再実行するとサービスが整理します。
- オーナー以外のメッセージは `--guests` を指定しない限り意図的に無視します。
- 音声メッセージは文字起こししません。

## 詳細設定

インストーラーは bun がなければインストールし、SenPI/OMO の `pi` コマンドを維持するため
オリジナルの Pi を別の場所（`~/.local/share/iyen/upstream-pi`）にインストールします。
対応パッケージは `@earendil-works/pi-coding-agent` **1.8.x** で、既定では 1.8.0 を
インストールします（`IYEN_PI_VERSION`、`IYEN_PI_PREFIX`）。既存の upstream Pi を使う場合は
`IYEN_PI_BINARY` に CLI の絶対パスを指定します。インストーラーとホストはシンボリックリンクを
解決し、npm パッケージ名・バージョン・CLI エントリー・報告バージョンを検証します。
ラッパーや SenPI/OMP は拒否します。Herdr Core が `herdr-core` としてのみ入っている場合は
`~/.local/bin/hc` リンクを作成します。

各マシンの絶対パスに置き換えてください。`node` も絶対パスが必要です。
手動の `bun link` は設定を作成しません。インストーラーは設定がない場合だけ作成し、既存ファイルを保持します。

```json
{
  "stateDir": "pi-state",
  "defaultCwd": "/absolute/project",
  "runtime": {"kind": "pi"},
  "local": {
    "binary": "/absolute/iyen/upstream-pi/node_modules/.bin/pi",
    "node": "/absolute/bin/node",
    "root": "/absolute/private/pi-hosts"
  },
  "machines": {
    "worker": {
      "binary": "/remote/iyen/upstream-pi/node_modules/.bin/pi",
      "node": "/remote/bin/node",
      "root": "/remote/private/pi-hosts"
    }
  }
}
```

ローカルセッションも Herdr Core で管理します。`--on` なしでは `local`、
`--on worker` では `machines.worker` を使います。対象に Node.js、オリジナルの Pi、
プロバイダー認証を用意し、`hc machine ls --json` で名前を確認してください。
リモートパスと cwd は対象マシン上の値です。サービスは操作元で実行し、リモート失敗時に
ローカルへ切り替えません。任意の `agentDir` は各対象の絶対 Pi プロファイルパスです。
SenPI と既定の認証状態を共有する場合は、別プロファイルを指定してください。

```sh
iyen doctor
iyen serve
# Separate operator shell:
iyen pi --model MODEL --effort LEVEL --cwd /absolute/project
iyen status lead
iyen health
```

設定は `IYEN_PI_CONFIG` または `${XDG_CONFIG_HOME:-$HOME/.config}/iyen/pi.json`、
状態は `IYEN_PI_STATE_DIR` で選択します。リモートは `--on MACHINE` を使います。
詳細は `iyen help` を参照してください。インストール済みの `dori` も同じ Pi コマンドを実行します。

`iyen codex`、`iyen omp`、旧 Python 有効化スクリプトと旧リード起動・接続経路は削除されました。
Codex/OMP の設定・セッション・メール・履歴は読み取り専用で保持し、Pi は別の状態を使います。
過去の ID を Pi の対象に変換したり、不確かなメールを自動再送したりしません。
既存の稼働サービスは別途移行が必要です。

実際の所有者の依頼には元のスレッドで返信し、対象 Slack メッセージには Iyen の
`eyes` リアクションを付けます。周囲の会話を新しい作業に変換しません。
範囲・モデル・推論設定・完了条件を指定して委任し、実際の成果物を検証します。

[Setup](skills/dori-mode/references/setup.md) ·
[Commands](skills/dori-mode/references/scripts.md) ·
[Historical compatibility](skills/dori-mode/references/legacy-compat.md) ·
[Iyen skill](skills/iyen/SKILL.md)

```sh
cd skills/dori-mode/scripts
bun test
bun run typecheck
```

MIT.

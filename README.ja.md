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

### 4. Slack アプリを作成

1. <https://api.slack.com/apps> → **Create New App** → **Paste a manifest** でワークスペースを選び、
   [`slack-app-manifest.json`](skills/dori-mode/references/slack-app-manifest.json) を貼り付けます（`name` は変更可）。
2. **Install App** → **Install to workspace** → **許可**。**Bot User OAuth Token**（`xoxb-...`）をコピー。
3. **Basic Information** → **App-Level Tokens** → **Generate Token and Scopes** で
   `connections:write` を追加して生成し、トークン（`xapp-...`）をコピー。
4. 自分の Slack メンバー ID（プロフィール → ⋯ → **メンバー ID をコピー**、`U...`）を確認します。
   ここに書いたオーナーだけが Iyen に作業を依頼できます。

### 5. 設定

```sh
mkdir -p ~/.config/iyen && cat > ~/.config/iyen/slack.env <<'EOF'
DORI_SLACK_TOKEN=xoxb-...
DORI_SLACK_APP_TOKEN=xapp-...
DORI_SLACK_OWNERS=U0123456789
EOF
chmod 600 ~/.config/iyen/slack.env
```

`~/.config/iyen/pi.json` に Slack アダプターと返信フックを追加します。パスは絶対パスで、
`/home/you` と オーナー ID を自分の値に置き換えます:

```json
"ingress": [{"id": "slack", "command": ["/home/you/.bun/bin/iyen", "ingress", "slack"], "owners": ["U0123456789"]}],
"hooks": {"threadReply": ["/home/you/.bun/bin/iyen", "send", "slack", "--ref", "{thread}", "--text", "{text}"]}
```

### 6. 起動とテスト

```sh
# ターミナル 1: サービス（hc ターミナルやプロセス管理で常駐）
set -a; . ~/.config/iyen/slack.env; set +a
iyen serve

# ターミナル 2: リードを起動して確認
iyen pi --model MODEL --effort low --cwd ~/iyen-work
iyen health   # target.verified true、delivery "ready"、ingress slack "running" なら正常
```

Slack でアプリ名を検索し、**メッセージ** タブから DM を送るとリードが同じスレッドで返信します。
止めるときはリードの hc ターミナルを先に終了し、次に `iyen serve` を止めます。

### トラブルシューティング

- `iyen health` で ingress が `failed`: env ファイルを読み込んだ状態で `iyen ingress slack` を
  直接実行してエラーを確認します（Ctrl+C で終了）。
- hc ターミナルで `env: 'bun': No such file or directory`: bun のインストール前に hc サーバーが
  起動していました。PATH を明示する（`hc run -- env PATH="$PATH" iyen serve`）か hc を再起動します。
- `Managed Pi launch outcome unknown`: 前回の起動がホストターミナルを残しています。削除せずに
  同じ引数で `iyen pi` を再実行するとサービスが整理します。
- `DORI_SLACK_OWNERS` にない人のメッセージは意図的に無視します。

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

[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

# Iyen — upstream Pi ランタイム

Iyen のメッセンジャーリードとワーカーレーンは upstream Pi で実行し、
Herdr Core (`hc`) で管理します。サービスは正確なマシン・端末・セッションと
永続メール状態を管理します。待機状態や受信 ACK は配信・作業完了の証拠ではありません。

Bun、Node.js、upstream Pi、Herdr Core とプロバイダー・メッセンジャー認証が必要です。

SenPI の `pi` コマンドを維持するため、オリジナルの Pi を別の場所にインストールします。
対応パッケージは `@earendil-works/pi-coding-agent` **1.8.x**、例では 1.8.0 に固定します。
インストーラーとホストはシンボリックリンクを解決し、npm パッケージ名・バージョン・
CLI エントリー・報告バージョンを検証します。ラッパーや SenPI/OMP は拒否します。

```sh
npm install --prefix "$HOME/.local/share/iyen/upstream-pi" @earendil-works/pi-coding-agent@1.8.0
export IYEN_PI_BINARY="$HOME/.local/share/iyen/upstream-pi/node_modules/.bin/pi"
"$IYEN_PI_BINARY" --version
# From the repository root; requires git, Bun 1.3+, Python 3, Node.js and hc:
bash install.sh
```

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

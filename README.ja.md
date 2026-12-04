[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

# Iyen — upstream Pi ランタイム

Iyen のメッセンジャーリードとワーカーレーンは upstream Pi で実行し、
Herdr Core (`hc`) で管理します。サービスは正確なマシン・端末・セッションと
永続メール状態を管理します。待機状態や受信 ACK は配信・作業完了の証拠ではありません。

Bun、Node.js、upstream Pi、Herdr Core とプロバイダー・メッセンジャー認証が必要です。

```sh
cd skills/dori-mode/scripts
bun install --frozen-lockfile
bun link

iyen doctor
iyen serve
# Separate operator shell:
iyen pi --model MODEL --effort LEVEL --cwd /absolute/project
iyen status lead
iyen health
```

設定は `IYEN_PI_CONFIG` または `${XDG_CONFIG_HOME:-~/.config}/iyen/pi.json`、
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

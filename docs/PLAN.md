# claude-deck 計画書（案）

依頼書をもとに書き直した計画です。合意をもらってから実装に入ります。
「推奨」と書いたものは、返事がなければそれで進める予定の案です。

## 0. 先に正直に：似たものがすでにある

調べたら、ほぼ同じことをする既存ツールがありました（どれも中身は未検証で、READMEを読んだだけです）。

| 名前 | 中身 | 今回との差 |
|---|---|---|
| [purplemux](https://raw.githubusercontent.com/subicura/purplemux/main/README.md)（MIT） | tmux（専用ソケット）+ node-pty + xterm.js。Claude Code の hooks で「作業中/入力待ち」を判定し、ポーリングで補完。Web Push、PWA、Tailscale Serve、パスワード認証 | **依頼書の要件をほぼ全部持っている**。ただし Windows は非対応と明記（WSL2 の中なら Linux として動く可能性はあるが未確認）。機能が多く「薄い」とは言いにくい |
| Claude Code 公式の Remote Control（`claude remote-control`） | 手元で動く Claude Code を Claude アプリから操作 | tmux 不要。ただし起動は手元のターミナルで1回ずつ必要で、「一覧から選んで起動」「ターミナルそのもの」は無いはず（未確認） |
| [buckle42/claude-code-remote](https://github.com/buckle42/claude-code-remote) | ttyd + tmux + 特殊キーボタン、Tailscale 前提 | macOS 専用、状態判定なし |
| [jp290/claude-deck](https://github.com/jp290/claude-deck)（MIT） | Bun + tmux + xterm.js、iPhone向け | **名前が同じ**。認証なし・プロジェクト1つだけ。こちらは private なので名前が被っても実害はない |

**私の意見**：purplemux を一度 WSL2 に入れて 30 分触ってみる価値はあります。
それで足りるなら作らなくていいし、「重い」「Windows で不安定」「自分の形にしたい」と分かれば、
下の計画は purplemux と同じ方式（hooks + tmux + node-pty）をもっと小さくやるものなので、そのまま進められます。
→ **決めてほしいこと Q1**

## 1. 目的（要約）

- スマホ（iPhone Safari 優先）と PC のブラウザから、プロジェクトを選んで Claude Code にそのまま指示できる
- ブラウザを閉じても、寝て起きても、同じ Claude Code の続きにつながる
- Claude Code 自体の機能（会話の継続、CLAUDE.md、承認フロー）は作り直さない。ジョブ管理・承認パイプライン・レビュー工程も入れない

## 2. 全体の形

```
iPhone / PC ブラウザ
   │  https（Tailscale の中だけ）
   ▼
Windows: tailscale serve  ──→  localhost:8787
                                   │（WSL2 の localhost 転送）
                                   ▼
WSL2 (Ubuntu): claude-deck サーバー（127.0.0.1:8787 だけで待ち受け）
   ├─ HTTP: 一覧・作成・終了の API と画面
   ├─ WebSocket: node-pty で `tmux -L claude-deck attach -t <名前>` をつなぐ
   └─ /api/hook: Claude Code の hooks から状態を受け取る（127.0.0.1 からだけ）
                                   │
tmux（専用ソケット claude-deck）── セッション1つ = プロジェクト1つ ── claude
```

- サーバーは **127.0.0.1 にしか bind しない**。外へは Windows 側の `tailscale serve` だけが出す（tailnet 内だけ、HTTPS 証明書も Tailscale が用意）
- 自分の普段の tmux には触らないよう、専用ソケット `-L claude-deck` を使う。WSL のターミナルからも `tmux -L claude-deck attach -t <名前>` で同じセッションに入れる

## 3. 技術スタック（提案）

**推奨：Node.js 22 + TypeScript、依存は最小限**

| 部分 | 採用 | 理由 |
|---|---|---|
| サーバー | `node:http` + `ws` + `node-pty` | フレームワークなし。xterm.js と同じ言語で、purplemux など前例も多い |
| 画面 | 素の TypeScript + xterm.js（+ fit addon）、esbuild で1ファイルに | React などは入れない。PWA の manifest を付けてホーム画面に置ける |
| 保存 | JSON ファイル（`~/.config/claude-deck/`） | DB は不要 |

ランタイム依存は `ws` `node-pty` `@xterm/xterm` `@xterm/addon-fit` 程度（通知を入れるなら `web-push` が増える）。
`node-pty` はネイティブビルドが要るので、WSL に `build-essential` と `python3` が必要です。

代案：**Go**（creack/pty + gorilla/websocket、xterm.js は埋め込み）。1バイナリで配れてネイティブビルド不要なのが利点。
どちらでも作れますが、画面側と同じ言語で済む Node を推します。→ **Q2**

## 4. Windows での動かし方の比較

| 案 | セッションの持続 | 状態の取得 | 評価 |
|---|---|---|---|
| **A. WSL2 + tmux（推奨）** | tmux が持つので、サーバーが落ちても Claude は生きている | `capture-pane` / `list-panes` で取れる | 枯れていて確実。プロジェクトは WSL の ext4（`~/ghq`）に置くので速い |
| B. PowerShell + ConPTY を自前で持つ | サーバーのプロセスが PTY を抱えるので、**サーバー再起動で全部死ぬ**。防ぐには常駐デーモンを別に作る = tmux を自作することになる | 自前で画面バッファを持つ必要あり | 却下 |
| C. psmux（Rust 製の Windows ネイティブ tmux 互換） | tmux と同じコマンド体系で、持続もあるとされる | tmux 互換なら同じ | 面白いが新しく、Claude Code の Windows ネイティブ版（Git Bash 依存）と組み合わせた実績が見えない。**今回は見送り**。tmux 呼び出しを1ファイルにまとめておくので、後で差し替えは可能 |

## 5. tmux セッションの設計

- **名前**：`<owner>__<repo>` を tmux で使える文字（英数字 `_` `-`）に直し、パスの短いハッシュを付ける。例 `takoyakidath__claude-deck-3f9a1c`。セッションにはオプション `@deck_path` で元のパスも持たせる
- **起動**：`tmux -L claude-deck new-session -d -s <名前> -c <ディレクトリ> -e CLAUDE_DECK_SESSION=<名前>` でログインシェルを立て、そこへ `claude` を打ち込む
  - シェルの上で動かすので、Claude を終了してもシェルが残り、`claude -c` で手で戻れる
  - `CLAUDE_DECK_SESSION` は hooks がどのセッションの話か知るため（6章）
- **再接続**：ブラウザ1つにつき `tmux attach` を1本。スマホと PC で同時に開いたら、最後に触った方の大きさに合わせる（`window-size latest`）
- **リサイズ**：xterm.js の fit addon → WebSocket → `pty.resize()` → tmux が追随
- **終了（kill）**：確認ダイアログでプロジェクト名を表示し、もう一度押して `kill-session`
- **PC 再起動後**：tmux は消えるので、一覧では「前回あり・今は停止」と出す。開くと `claude --continue`（そのフォルダの直前の会話の続き）で起動。「新しく始める」も選べる。→ **Q5**
- **履歴を読む**：スマホで tmux のスクロールは辛いので、「履歴」ボタンで `capture-pane -p -S -3000` をただのテキストとして表示（選択・コピーできる）

## 6. 状態判定（作業中 / 入力待ち）

**主役は Claude Code の hooks、補助にポーリング。**

Claude Code は決まった瞬間にフックを呼べます（公式ドキュメントで確認）。それを小さなスクリプト `claude-deck-hook` で受けて、
`CLAUDE_DECK_SESSION` が付いていれば `http://127.0.0.1:8787/api/hook` に送ります。付いていなければ（deck の外で起動した claude）何もせず終了。

| フック | 状態 |
|---|---|
| `UserPromptSubmit`, `PostToolUse` | 作業中（`PreToolUse` は毎回の起動コストを避けるため入れない） |
| `Notification`（`permission_prompt`, `elicitation_dialog`） | 入力待ち（承認） |
| `Stop`, `Notification`（`idle_prompt`） | 入力待ち（返事待ち）。`Stop` の最後の返答の1行目を一覧に出す |
| `SessionEnd` | Claude 停止（シェルだけ） |

補助のポーリング（2秒ごと、tmux に聞くだけ）：
- tmux セッションが無い → **セッションなし**
- ペインで動いているのがシェル（bash/zsh）→ **Claude 停止中**
- hooks の情報がまだ無いとき → 最終出力から3秒以内なら作業中、それ以外は入力待ち

hooks の入れ場所：**`~/.claude/settings.json`（ユーザー全体）に、`claude-deck install-hooks` コマンドで追加**（元ファイルはバックアップ、`uninstall-hooks` で外せる）。
各プロジェクトの `.claude/settings.local.json` に書く案もありますが、全リポジトリにファイルが増えるので推しません。
deck の外で使う claude にもフックは走りますが、上の通り何もせずすぐ終わります。→ **Q3**

## 7. スマホの入力 UI

- **特殊キーの帯**（画面下、キーボードの上に固定）
  - 1段目：`Esc` `Tab` `⇧Tab`（Claude のモード切替） `↑` `↓` `←` `→` `Enter`
  - 2段目（開閉式）：`Ctrl+C` `/` `1` `2` `3`（承認メニュー用） `Ctrl+O` `Ctrl+L`
  - 承認待ちのときは `1` `2` `3` を目立たせる
  - `Ctrl+D` は Claude を落とすので置かない
- **入力欄（テキストエリア）**：iPhone で xterm.js に直接日本語を打つと変換が崩れやすいので、普通の入力欄で書いて「送信」。
  中身は tmux の `set-buffer` + `paste-buffer -p`（貼り付け扱い）で送るので、複数行もそのまま届く。「送信（Enter付き）」と「貼るだけ」の2ボタン
- 文字サイズの ＋ / －
- PC では xterm.js に直接打てる（今まで通り）
- 画像の添付は v1 ではやらない

## 8. 通知

| 案 | 中身 | 長所 | 短所 |
|---|---|---|---|
| a. ページ内だけ | 一覧のバッジ、タブのタイトル、音 | 外部依存なし | ページを開いていないと分からない |
| b. Web Push | iPhone はホーム画面に追加した PWA なら iOS 16.4 以降で届く。HTTPS が要るが `tailscale serve` で満たせる | ページを閉じていても届く。外部サービスにプロジェクト名が出ない（Apple の配信網は通る） | 鍵（VAPID）の管理と `web-push` 依存が増える。iPhone 側の設定が少し要る |
| c. ntfy / Discord Webhook など | URL に POST するだけ | 一番かんたん | 外部サービスにプロジェクト名や返答が流れる |

**推奨：v1 は a、つぎに b を足す**。通知は「作業中 → 入力待ち」に変わった瞬間だけ、そのセッションをどこかのブラウザが開いていないときだけ送る。→ **Q4**

## 9. 認証・安全

- パスワードは **scrypt でハッシュして `~/.config/claude-deck/auth.json`（権限 600）** に保存。`claude-deck set-password` で設定。環境変数 `CLAUDE_DECK_PASSWORD_HASH` でも渡せる
- 生のパスワードやトークンはコード・リポジトリ・ログに出さない。設定が無ければサーバーは起動を拒否する
- ログイン後は HttpOnly・SameSite=Strict のクッキー（HTTPS なら Secure）。署名用の秘密鍵もランダム生成して同じ 600 のファイルに
- WebSocket もクッキーと `Origin` を確認（よそのページからの接続を拒否）
- ログインは連続失敗で待ち時間を入れる
- `/api/hook` は 127.0.0.1 からだけ、別のローカル用トークン（600 のファイル）付きで受ける
- bind は既定で `127.0.0.1`。`0.0.0.0` にするには明示的なフラグが必要で、起動時に警告を出す

## 10. 常駐化（Windows 再起動後に自動で戻る）

1. **WSL2 側**：`/etc/wsl.conf` に `[boot] systemd=true`。claude-deck は systemd のユーザーサービスにして、`loginctl enable-linger` で常時起動
2. **WSL を起こして落とさない**：タスクスケジューラに「ログオン時」に `wsl.exe -d Ubuntu --exec sleep infinity` を非表示で走らせるタスクを登録（登録用の PowerShell スクリプトを同梱、実行するのは本人）。`.wslconfig` の `vmIdleTimeout=-1` も併用
   - **注意**：WSL のアイドル停止の挙動は WSL のバージョンで変わっていて、ネット上の手順も「動いた気がする」レベルのものが多いです。手元での確認が必要
3. **外への公開**：Windows 側で `tailscale serve --bg 8787` を一度実行（設定は再起動後も残る）
4. **ログインしないでも動く必要があるか**で手順が変わります。「ログオン後に自動で戻る」なら上の通りで簡単。「電源を入れただけで動く」は WSL の制約で難しめ（Windows の自動ログオンを使うのが現実的）→ **Q6**

## 11. 画面

- **一覧**：カード1枚 = プロジェクト。名前、owner、状態バッジ、最終アクティビティ、最後の返答の1行目
  - 並び順：最近使った順（deck で開いた時刻、無ければフォルダの更新時刻）/ 名前順
  - 状態で絞り込み（入力待ちだけ、など）
- **新規作成**（ボタン1つ → シート）
  - 「空のフォルダ」：owner（既定 `takoyakidath`、設定で変更可）、リポジトリ名、`git init` するかのチェック
  - 「clone」：URL を入れる。ghq と同じ場所（`~/ghq/<host>/<owner>/<repo>`）に `git clone`（ghq 本体は不要）
  - 作ったらそのままセッション起動 → ターミナルへ
- **ターミナル**：全画面 xterm.js。上に戻る・名前・状態・履歴・終了、下にキー帯と入力欄

## 12. やらないこと

ジョブ管理・承認パイプライン・レビュー工程、Claude Code の機能の作り直し、複数ユーザー、公開インターネットへの露出、
Windows ネイティブ版（PowerShell/ConPTY/psmux）、ファイルブラウザやエディタ、画像添付（v1）、Autopilot Dev のコードやデータへの変更。

## 13. リポジトリの形（予定）

```
src/server/   http・ws・tmux・projects・auth・hooks・config
src/web/      index.html・app.ts・style.css・manifest
bin/          claude-deck（CLI: serve / set-password / install-hooks / uninstall-hooks）, claude-deck-hook
deploy/       systemd ユーザーサービス、Windows タスク登録用 PowerShell、.wslconfig / wsl.conf の例
test/         tmux を使う結合テスト（claude の代わりに偽スクリプト）
docs/PLAN.md  この計画
README.md     起動方法・常駐化・認証設定
```

## 14. 進め方

1. サーバー・認証・一覧・tmux 起動/接続・ターミナル・キー帯・入力欄
2. hooks による状態判定 + ポーリング補助
3. 新規作成 / clone、終了、履歴表示、再起動後の `--continue`
4. systemd・タスクスケジューラ・tailscale serve の手順と README
5. （合意したら）Web Push

それぞれ小さめの PR にします。

## 15. 確認できること・できないこと

私が作業しているのはクラウドの Linux コンテナなので、**Windows・WSL2・Tailscale・iPhone Safari・本物の Claude Code（ログイン済み）では試せません**。
こちらでは tmux と偽の claude スクリプトで、起動・接続・リサイズ・状態判定・認証をテストします。
実機での確認（特に 10章の常駐化と、iPhone での日本語入力）はお願いすることになります。

## 決めてほしいこと

| # | 質問 | 推奨 |
|---|---|---|
| Q1 | purplemux や公式 Remote Control があるけど、自作で進める？ | 自作で OK（先に purplemux を試すのもあり） |
| Q2 | 技術は Node.js + TypeScript でいい？ | Node（代案は Go） |
| Q3 | 状態判定のフックを `~/.claude/settings.json` に入れていい？（コマンドで追加・削除） | 入れる |
| Q4 | 通知は？ | v1 はページ内だけ、次に Web Push |
| Q5 | PC 再起動後のセッションは？ | 開いたときに `claude --continue` で再開（起動時に全部立ち上げはしない） |
| Q6 | Windows にログインしないでも動く必要がある？ | ログオン後に自動で戻れば十分 |

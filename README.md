# claude-deck

Claude Code CLI を tmux 越しにブラウザ（スマホ優先）から操作する、薄い Web ラッパーです。

- `~/ghq/<host>/<owner>/<repo>` のプロジェクトを一覧し、プロジェクトごとに tmux セッションを1つ持つ
- ブラウザを閉じても tmux と Claude Code は動き続ける。開き直すとそのまま続き
- PC を再起動したあとは、開くときに `claude --continue` で直前の会話から再開できる
- 一覧で「作業中 / 承認待ち / 入力待ち / Claude停止 / セッションなし」が分かる（Claude Code の hooks を使用）
- 開いていないプロジェクトが入力待ち・承認待ちになったら、iPhone や PC にプッシュ通知（Web Push）
- 一覧の 📊 で使用量の表：今の5時間枠（残り時間・内訳）、期間・日・プロジェクト・モデルごとのトークン数。このPCの `~/.claude/projects` の記録から数える推定で、プランの上限に対する % は Claude Code の `/usage` で見る
- スマホ用に特殊キーの帯（Esc、Tab、⇧Tab、矢印、Enter、Ctrl+C、1/2/3 など）と、日本語が打ちやすい入力欄

Claude Code 自体の機能（会話の継続、CLAUDE.md、承認フロー）は作り直していません。ターミナルの中身はそのままの Claude Code です。
設計の背景は [docs/PLAN.md](docs/PLAN.md) にあります。

> **注意**：任意のコマンドを動かせるツールです。公開インターネットには出さず、Tailscale の中だけで使ってください。
> サーバーは既定で `127.0.0.1` にしか bind しません。

## 構成

```
iPhone / PC ─https─▶ Windows の tailscale serve ─▶ localhost:8787 ─▶ WSL2 の claude-deck ─▶ tmux -L claude-deck ─▶ claude
```

## 必要なもの（WSL2 の Ubuntu の中）

- Node.js 20 以上（22 推奨）
- tmux（`sudo apt install tmux`）
- git
- `node-pty` のビルド用: `sudo apt install build-essential python3`
- Claude Code（WSL の中にインストールし、一度 `claude` を起動してログインしておく）
- Windows 側に Tailscale

## インストール

```bash
mkdir -p ~/ghq/github.com/takoyakidath
git clone https://github.com/takoyakidath/claude-deck ~/ghq/github.com/takoyakidath/claude-deck
cd ~/ghq/github.com/takoyakidath/claude-deck
npm ci
npm run build
./bin/claude-deck doctor
```

`doctor` が NG を出したら、その行に書いてあるものを入れてください。

## 認証の設定

```bash
./bin/claude-deck set-password
```

- 12文字以上。パスワードは **scrypt でハッシュ化**して `~/.config/claude-deck/auth.json`（権限 600）に保存されます。平文はどこにも残りません
- 同じファイルにクッキー署名用のランダムな鍵が入ります。パスワードを変えると鍵も作り直され、ログイン中のブラウザはすべてログアウトされます
- hooks 用のトークンは `~/.config/claude-deck/hook-token`（権限 600）に自動で作られます
- 環境変数で渡したい場合は `CLAUDE_DECK_PASSWORD_HASH` にハッシュ文字列（`auth.json` の `passwordHash` と同じ形式）を入れてください
- これらのファイルが他のユーザーから読める権限だと、サーバーは起動を拒否します
- 以前の版（8文字以上）で決めた短いパスワードもそのまま使えますが、12文字以上に作り直すことをおすすめします（作り直すと全端末がログアウトされます）
- ログインは 7 日有効（`sessionTtlSeconds` で変更可）。5回続けて失敗すると、失敗のたびに待ち時間が倍になります（1秒、2秒、4秒…最大15分）。この待ちは全体で共通なので、だれかが総当たりしている間は自分も待たされます
- 一覧画面の 🔑 から「この端末からログアウト」と「すべての端末からログアウト」ができます。後者はクッキー署名の鍵だけを作り直すので、パスワードは変わらず、ほかの端末のログインと開いているターミナルがすべて切れます。スマホをなくしたときに使ってください

認証情報はリポジトリには一切入りません。

## 状態判定の hooks を入れる（推奨）

```bash
./bin/claude-deck install-hooks            # ~/.claude/settings.json に追加
./bin/claude-deck install-hooks --dry-run  # 書き込まずに結果だけ表示
./bin/claude-deck uninstall-hooks          # 外す
```

- 既存の設定は残したまま、claude-deck の分だけを足します。書き込む前に `settings.json.bak-claude-deck-<日時>` を作ります
- 追加するフック: `UserPromptSubmit` `PostToolUse` `PermissionRequest` `Notification` `Stop` `SessionStart` `SessionEnd`
- claude-deck が起動したセッションの中（環境変数 `CLAUDE_DECK_SESSION` がある時）だけ動きます。それ以外の claude では何もせずに終わります。何も出力せず、必ず終了コード 0 で終わるので、Claude Code の動きは変わりません
- 入れなくても動きます。その場合の状態は「最後の出力から3秒以内なら作業中、それ以外は入力待ち」という推測になり、画面に「（推測）」と出ます
- リポジトリの場所を変えたり node を入れ替えたりしたら、もう一度 `install-hooks` を実行してください（node と hook.js の絶対パスを書き込むため）

## 起動（手動）

```bash
./bin/claude-deck serve
```

`http://127.0.0.1:8787` で待ち受けます。WSL の中のブラウザか、Windows のブラウザで `http://localhost:8787` を開いて確認できます。

## スマホから使う（Tailscale）

Windows の PowerShell で一度だけ:

```powershell
tailscale serve --bg 8787
```

これで `https://<PC名>.<tailnet名>.ts.net/` が tailnet の中だけに公開されます（証明書も Tailscale が用意します）。設定は再起動後も残ります。
iPhone の Safari でその URL を開き、共有 →「ホーム画面に追加」するとアプリのように使えます。

Windows の localhost から WSL のサーバーに届かない場合は、`%UserProfile%\.wslconfig` に `networkingMode=mirrored` を入れてください（[deploy/windows/wslconfig.example](deploy/windows/wslconfig.example)）。

ログインや操作で「bad origin」と出たら、ブラウザのアドレス欄の URL（例 `https://mypc.example-tailnet.ts.net`）を `allowedOrigins` に足してください（下の設定）。

### Tailscale のアカウントで絞る（任意・既定はオフ）

tailnet の中のだれでもログイン画面までは来られます。自分の Tailscale アカウントからだけ受け付けたいときは、`allowedTailscaleUsers` にログイン名を入れます。

```json
{ "allowedTailscaleUsers": ["you@github"] }
```

- tailscale serve は、tailnet の人の端末から来たリクエストに `Tailscale-User-Login` ヘッダーを付けて渡します。claude-deck はこのヘッダーがリストに入っていないと、ログイン画面も含めて 403 を返します（大文字小文字は区別しません）
- ログイン名は Tailscale の管理画面の Users に出ている名前です（例 `you@github`、`you@gmail.com`）
- オンにすると、PC から `http://127.0.0.1:8787` を直接開いても 403 になります（ヘッダーが無いため）。PC からも `https://<PC名>.<tailnet名>.ts.net/` を使ってください
- タグを付けた端末や、ほかの tailnet から共有された端末からのリクエストにはヘッダーが付かないので入れません
- hooks の受け口（`/api/hook`）はトークンで守っているので、この制限の対象外です
- 同じ PC の中で動くプログラムはヘッダーを偽造できます。これはほかの端末・ほかの人を締め出すためのもので、PC の中の防御ではありません
- **未確認**：実際の tailscale serve がこのヘッダーを付けること、付ける名前の形は手元で確かめていません。オンにして 403 になったら、サーバーのログに「refused: Tailscale login not in allowedTailscaleUsers」と出ます。いったん `[]` に戻せば元どおりです

さらに固くするなら、Tailscale の管理画面のアクセス制御（ACL）で、この PC の 443 番ポートに自分の端末だけが届くようにしてください。これは claude-deck の外の設定です。

## Cloudflare Tunnel で外から使う（Tailscale の代わり）

Tailscale の代わりに Cloudflare Tunnel でつなぐこともできます。iPhone に何も入れずに Safari から開けて、PC 側から Cloudflare へ外向きにつなぐだけなのでルーターやファイアウォールの設定もいりません。

**先に知っておくこと**
- **インターネットに出ます。** Tailscale は自分の端末しか届きませんが、トンネルの URL はだれでも開けます。必ず Cloudflare Access（Cloudflare のログイン画面）を前に置き、自分のメールアドレスだけ通してください。claude-deck はシェルを動かせるので、Access 無しで公開してはいけません
- そのため claude-deck 側でも、Access を通ったときに付くトークン（`Cf-Access-Jwt-Assertion`）を毎回確かめます。署名・アプリ（AUD）・期限・メールアドレスが合わないものは、ログイン画面も含めて 403 にします。Access の設定を間違えて外してしまっても、claude-deck の手前で止まります
- **Cloudflare は中身を見られる位置にいます。** https は Cloudflare でいったん解かれ、トンネルでまた包まれます。ターミナルの文字は Cloudflare を通ります。Tailscale は端末どうしで暗号化されるので、ここは Tailscale の方が固いです
- 自分のドメインが Cloudflare にある（ネームサーバーが Cloudflare）必要があります。Zero Trust は無料プランで使えます
- Tailscale の `allowedTailscaleUsers` とは同時に使えません（起動時にエラー）。トンネルにするなら `[]` に戻してください

**順番が大事です：Access を先に作り、トンネルの公開ホスト名を後に足します。** 逆にすると、少しの間パスワードだけで守られた状態が公開されます。

1. **Access のアプリを作る**（Cloudflare の Zero Trust の画面）
   - Access → Applications → Add an application → Self-hosted
   - ドメインは使う名前（例 `deck.example.com`）、ポリシーは Allow、Include に「Emails」で自分のメールアドレスだけ
   - ログイン方法は最初から入っている「One-time PIN」（メールに届く番号）で十分です
   - 作ったアプリの「Application Audience (AUD) Tag」を控える。チーム名は Settings にある `<チーム名>.cloudflareaccess.com` の前の部分
2. **claude-deck の設定**（`~/.config/claude-deck/config.json`）。AUD とチーム名は秘密ではありません

   ```json
   {
     "cloudflareAccessTeam": "<チーム名>",
     "cloudflareAccessAud": "<AUD Tag>",
     "cloudflareAccessEmails": ["you@example.com"],
     "allowedOrigins": ["https://deck.example.com"],
     "secureCookie": "always",
     "allowedTailscaleUsers": []
   }
   ```

   `systemctl --user restart claude-deck` で起動し直すと、ログに「Cloudflare Access: … のトークンが無いリクエストは 403」と出ます。これで PC から `http://127.0.0.1:8787` を直接開いても 403 になります（PC からも `https://deck.example.com` を使ってください）
3. **cloudflared を WSL に入れる**（Cloudflare の [パッケージのページ](https://pkg.cloudflare.com/index.html) の手順。違っていたらそちらに合わせてください）

   ```bash
   sudo mkdir -p --mode=0755 /usr/share/keyrings
   curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg | sudo tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null
   echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' | sudo tee /etc/apt/sources.list.d/cloudflared.list
   sudo apt-get update && sudo apt-get install cloudflared
   ```
4. **トンネルを作ってトークンを保存する**
   - Zero Trust の Networks → Tunnels → Create a tunnel → Cloudflared。名前は `claude-deck` など
   - 入れ方の画面に出るコマンド（`cloudflared service install eyJ…`）は**実行せず**、まるごとコピーして次に貼ります（トークンの部分だけが残ります）

     ```bash
     ./bin/claude-deck set-tunnel-token        # 貼っても画面には出ません。~/.config/claude-deck/cloudflared.env（権限 600）に保存
     ./bin/claude-deck install-tunnel-service  # ~/.config/systemd/user/claude-deck-tunnel.service を書き出す
     systemctl --user daemon-reload
     systemctl --user enable --now claude-deck-tunnel
     ```

   - トークンを持っている人はだれでもこのトンネルを動かせます。リポジトリやチャットに貼らないでください。漏れたら Cloudflare の画面でトークンを作り直します
5. **公開ホスト名を足す**：トンネルの Public Hostname に、1 で決めた名前（`deck.example.com`）、Service は `HTTP`、URL は `127.0.0.1:8787`
6. **確かめる**
   - iPhone の Safari で `https://deck.example.com` を開く → Cloudflare のメールの番号 → claude-deck のパスワードの順に出れば OK
   - `./bin/claude-deck doctor` で `cloudflare-access` `cloudflared` `tunnel-token` `allowedOrigins` が OK
   - 別のブラウザ（ログインしていない状態）で開くと、claude-deck ではなく Cloudflare のログイン画面が出ること
7. **Tailscale をやめる場合**：Windows の PowerShell で `tailscale serve --https=443 off`。cloudflared は WSL の中から 127.0.0.1 につなぐので、tailscale serve のための `networkingMode=mirrored` も要らなくなります（外すと Windows の localhost に届かなくなり、少し固くなります）

**使っていて起きること**
- Access のログインには期限があります（アプリの Session Duration）。切れると、操作したときにページが読み込み直されて Cloudflare のログイン画面が出ます
- Cloudflare は静かな接続や、Cloudflare 側の更新のときに WebSocket を切ります。claude-deck はサーバーから 25 秒ごとに確認を送り、切れたらつなぎ直します。スマホをロックや別のアプリから 15 秒以上たって戻したときも、ターミナルとブラウザ画面はつなぎ直します
- プッシュ通知はそのまま使えます（通知はサーバーから Apple / Google へ送るので、トンネルを通りません）
- **未確認**：本物の Cloudflare Access と cloudflared での動き（この確認環境では Cloudflare につなげないので、Access のトークンは手元で作った鍵で確かめています）、iPhone のホーム画面に追加したアプリで Access のログインがうまく出るか

## 常駐化（PC を再起動しても自動で戻す）

1. **WSL で systemd を有効にする**（[deploy/wsl/wsl.conf.example](deploy/wsl/wsl.conf.example)）

   ```bash
   sudo tee -a /etc/wsl.conf <<'CONF'
   [boot]
   systemd=true
   CONF
   ```

   すでに `[boot]` がある場合は、その下に `systemd=true` を足してください。Windows 側で `wsl --shutdown` してから WSL を開き直します。

2. **claude-deck をユーザーサービスにする**

   ```bash
   ./bin/claude-deck install-service      # ~/.config/systemd/user/claude-deck.service を書き出す
   systemctl --user daemon-reload
   systemctl --user enable --now claude-deck
   sudo loginctl enable-linger "$USER"
   ```

   - サービスファイルには、今の node の絶対パスと今の `PATH` が書き込まれます（nvm などで入れた node / claude が見つかるように）
   - `KillMode=process` なので、サービスを再起動しても tmux と Claude Code のセッションは止まりません
   - ログ: `journalctl --user -u claude-deck -f`

3. **WSL を止めないようにする**（Windows 側）
   - `%UserProfile%\.wslconfig` に `vmIdleTimeout=-1`（[例](deploy/windows/wslconfig.example)）
   - ログオン時に WSL を起こして動かし続けるタスクを登録（管理者の PowerShell）:

     ```powershell
     powershell -ExecutionPolicy Bypass -File .\deploy\windows\register-task.ps1 -Distro Ubuntu
     ```

     `-Distro` は `wsl -l -q` で出る名前。外すときは `-Uninstall` を付けて実行

4. **Tailscale** は Windows のサービスとして自動起動し、`tailscale serve --bg` の設定も残ります

これで「Windows にログオン → タスクが WSL を起こす → systemd が claude-deck を起動」の順に戻ります。
tmux のセッションは再起動で消えますが、一覧では「前回あり」と表示され、開くと `claude --continue` で直前の会話に戻れます。

## 夜や使っていないときの負荷

- 一覧も端末も開いていない状態が 2 分続くと、claude-deck は tmux を見る間隔を 2 秒から 30 秒に延ばします（`idlePollAfterSeconds` / `idlePollIntervalMs`）。開くとすぐ最新の状態を取り直して元に戻ります。hooks からの知らせはいつでもすぐ届くので、通知は遅れません
- ただ、claude-deck 自身の負荷はもともと小さく（2 秒ごとに `tmux list-panes` を 1 回）、これで目に見えて静かになるとは限りません。メモリの大半を使っているのは、開いたままの Claude Code のセッションと、`vmIdleTimeout=-1` で止まらない WSL の VM です
- 寝る前に、もう使わないプロジェクトを開いて上の「終了」で閉じると、そのぶんのメモリが空きます。会話は残るので、次に開くと `--continue` で戻れます
- `.wslconfig` で WSL が使うメモリの上限（`memory=`）と、使い終わったキャッシュを Windows に返す設定（`[experimental] autoMemoryReclaim=dropCache`）を入れられます（[例](deploy/windows/wslconfig.example)）。上限を小さくしすぎると Claude Code が落ちるので、様子を見ながら決めてください
- **未確認**：実機でのメモリ使用量やファンの音が、これでどれだけ変わるかは測っていません

## WSL の守りを固める（任意）

WSL は Windows から切り離された箱ではありません。初期設定のままだと、WSL の中のシェルから次のことができます。claude-deck に入られたら、同じことをされると考えてください。

- `/mnt/c` から C ドライブを読み書きする
- `powershell.exe` などの Windows のプログラムを動かす
- `networkingMode=mirrored` なので、Windows の localhost で待ち受けているサービスにつなぐ

`/etc/wsl.conf` で減らせます（[例](deploy/wsl/wsl.conf.example)）。変えたら Windows 側で `wsl --shutdown` してから開き直し、`./bin/claude-deck doctor` の最後の「Windows 側への届き方」で反映されたか確かめてください。

| 設定 | 止まること | できなくなること |
|---|---|---|
| `[interop] enabled=false` | WSL から Windows のプログラムを起動する | WSL から `code .`・`explorer.exe .`・`clip.exe` を使う。Windows の Git Credential Manager を WSL の git から使う設定だと push できなくなる（WSL 側で `gh auth login` などに切り替える）。Claude Code のログインでブラウザが自動で開かなくなる（表示される URL を手で開く） |
| `[interop] appendWindowsPath=false` | Windows の PATH が WSL に入る | 上と同じく Windows のコマンドを名前だけで呼ぶこと |
| `[automount] enabled=false` | C: などが `/mnt/c` につながる | WSL から Windows のファイルを読む・書くこと（Claude Code に Windows 側のフォルダを触らせる使い方） |

Windows のファイルを読めれば十分なら、自動接続を切ったうえで `/etc/fstab` に読み取り専用でつなぐ手もあります（**未確認**。手元の WSL で試していません）。

```
C: /mnt/c drvfs ro,metadata 0 0
```

ほかの選択肢と、効かないこと:

- **claude-deck 専用のディストリビューションを分ける**：`wsl.conf` はディストリビューションごとなので、claude-deck と Claude Code だけを入れた別の Ubuntu で上の設定をすべて入れ、普段使いの Ubuntu はそのままにできます。いちばん分けやすい形です。その場合 `register-task.ps1 -Distro <新しい名前>` で登録し直してください
- **ネットワーク**：`networkingMode=mirrored` は tailscale serve（Windows 側）から claude-deck に届くために使っているので、外すとそのままでは動きません。Windows の localhost にパスワード無しのサービスを置かないようにしてください
- **sudo**：WSL の中で sudo できる人は `/etc/wsl.conf` を書き戻せます（次の起動から効く）。これは「入られても Windows まで届きにくくする」ためのもので、完全な壁ではありません

常駐化への影響：`register-task.ps1` は Windows 側から `wsl.exe` を呼ぶだけ、tailscale serve も Windows 側で動くので、上の設定を入れても止まりません（Windows から WSL への方向は変わらないため）。systemd とユーザーサービスにも関係しません。**未確認**：実機で `wsl --shutdown` 後に自動で戻るところまでは試していません。

## Docker（コンテナ）

Claude Code はもともとシェルのコマンドを打てるので、WSL に Docker を入れれば `docker` をそのまま使えます。MCP は要りません。claude-deck には、外からコンテナの様子を**見るだけ**の画面（一覧の 🐳）があります。起動・停止・削除は claude-deck の画面ではできず、Claude に頼むと claude-deck の承認ボタンが出ます。

**Docker を自由に使える ＝ その PC の管理者とほぼ同じ**です。claude-deck は外から届くので、もし入られたら Docker 経由で WSL 全体を取られます。そのため **rootless Docker**（管理者権限なしで動く Docker）にしてください。入られても被害がこのユーザーの分にとどまります。Docker Desktop の WSL 連携は Windows 側の Docker を触る形になるので、claude-deck の WSL では使わないでください。

### 1. rootless Docker を入れる

1. Docker の公式手順（Install Docker Engine on Ubuntu）で Docker を入れ、`docker-ce-rootless-extras` と `uidmap` も入れる
2. 管理者権限で動く方の Docker を止めて、rootless にする

   ```bash
   sudo systemctl disable --now docker.service docker.socket
   sudo rm -f /var/run/docker.sock
   dockerd-rootless-setuptool.sh install
   systemctl --user enable --now docker
   export DOCKER_HOST=unix:///run/user/$(id -u)/docker.sock
   echo "export DOCKER_HOST=$DOCKER_HOST" >> ~/.bashrc
   docker info | grep -i rootless   # rootless と出れば OK
   ```

   - ユーザーを `docker` グループに入れないでください（入れると管理者とほぼ同じになります）
   - `sudo loginctl enable-linger "$USER"` は常駐化の手順で済んでいます。これで PC を起動し直しても Docker が戻ります
3. `systemctl --user restart claude-deck` のあと、一覧に 🐳 が出ます（`./bin/claude-deck doctor` の `-- docker:` でも分かります）

### 2. GPU（NVIDIA）を使う

- Windows 側に NVIDIA の最新ドライバーを入れます。**WSL の中に Linux 用の NVIDIA ドライバーは入れないでください**（Windows のドライバーがそのまま使われます）
- WSL に NVIDIA Container Toolkit を入れ（NVIDIA の Installing the NVIDIA Container Toolkit の手順）、rootless 用に設定します

  ```bash
  nvidia-ctk runtime configure --runtime=docker --config=$HOME/.config/docker/daemon.json
  systemctl --user restart docker
  sudo nvidia-ctk config --set nvidia-container-cli.no-cgroups --in-place
  docker run --rm --gpus all ubuntu nvidia-smi   # GPU の名前が出れば OK
  ```

- **未確認**：rootless ＋ WSL2 ＋ GPU の組み合わせは、NVIDIA の資料でも別々にしか書かれていません。`nvidia-smi` が通らなかったら、出た文字をそのまま見せてください

### 3. 置きっぱなしにするもの、ときどき動かすもの

アプリごとにフォルダを作って `compose.yaml` を置き、`docker compose up -d` で動かします。

```yaml
# ボットなど、ずっと動かすもの：PC を起動し直しても戻る
services:
  bot:
    build: .
    env_file: .env          # トークンなどはここ。リポジトリには入れない
    restart: unless-stopped
```

```yaml
# 読み上げなど、使うときだけ GPU で動かすもの：止めたら止まったまま
services:
  tts:
    image: <使うイメージ>
    restart: "no"
    deploy:
      resources:
        reservations:
          devices:
            - driver: nvidia
              count: all
              capabilities: [gpu]
```

使うときは Claude に「tts を起動して」と頼めば、`docker compose up -d` を承認ボタンつきで打ちます。終わったら `docker compose stop`。

### 4. Claude に任せる範囲を決める

見るだけのコマンドは確認なしで通し、それ以外（`run`・`compose up`・`stop`・`rm`・`build` など）は毎回 claude-deck に承認ボタンが出るようにします。`~/.claude/settings.json` の `permissions.allow` に足してください（ほかの設定は残したまま）。

```json
{
  "permissions": {
    "allow": [
      "Bash(docker ps:*)",
      "Bash(docker logs:*)",
      "Bash(docker inspect:*)",
      "Bash(docker images:*)",
      "Bash(docker stats --no-stream:*)",
      "Bash(docker compose ps:*)",
      "Bash(docker compose logs:*)",
      "Bash(nvidia-smi:*)"
    ]
  }
}
```

- ここに無い `docker` のコマンドは、Claude Code の初期設定どおり毎回確認が出ます。`"Bash(docker:*)"` のように広く許すのはやめてください
- `--permission-mode bypassPermissions` などで確認を飛ばしていると、この区別は効きません
- 「`-v /:/host` は禁止」のような細かい決まりは、この設定では確実には書けません。最後の守りは rootless です

### 画面（🐳）でできること

- コンテナの一覧（compose のプロジェクトごと、動作中が先）。状態、いつからか、イメージ、GPU を使うかどうか。開いている間は 10 秒ごとに更新
- 押すとそのコンテナの直近 300 行のログ（色の記号は取り除いて表示）
- claude-deck は Docker に「見る」問い合わせ（GET）しか送りません。使わないなら設定の `dockerSocket` を `"off"` に

## 使い方

- **一覧**：カードを押すと開きます。セッションがあればそのまま接続、無ければ「続きから / 新しく始める」を選べます。上の欄で名前を絞り込み、「入力待ち」「作業中」などで状態ごとに絞れます。承認待ち、入力待ちのプロジェクトは、並べ方に関係なく一番上に出ます
- **新規（＋）**：「空のフォルダ」（owner と名前、`git init` するか）か「clone」（`https://...`、`git@host:owner/repo`、`owner/repo`）。作ったらそのまま Claude Code が起動します。clone は ghq と同じ場所（`~/ghq/<host>/<owner>/<repo>`）に `git clone` します
- **ターミナル**
  - 下の入力欄に書いて「送信」で Claude に送ります（貼り付けとして送るので複数行もそのまま）。「貼る」は Enter を押さずに入れるだけ。PC では Ctrl+Enter でも送信
  - **承認・選択のボタン**：Claude Code が「❯ 1. Yes / 2. … / 3. No …」のような番号つきの選択肢を出すと、キーの帯の上に選択肢がそのまま大きなボタンで出ます。押すとその番号を送ります（Claude Code では番号を押すとその選択肢に決まります）。作業中は出しません。番号のない選択肢（テーマ選びなど）や、Claude の答えの中の番号つきリストでは出ません
  - キーの帯：Esc / Tab / ⇧Tab / ↑↓←→ / ⏎、「…」で ^C / 1 / 2 / 3 / / / ^O / ^L / Space。承認待ちのときは 1/2/3 が目立つ色になります
  - スマホではターミナルを触ってもキーボードは出ません（日本語変換が崩れるため）。直接打ちたいときは ⌨ を押します
  - **スクロール**：ターミナルを指で下になぞると前の出力に戻れます（PC ではマウスのホイール）。tmux の履歴（コピーモード）を動かすので、右上に「何行前 / 全体の行数」が出ます。いちばん下まで戻すか、右下の「↓ 最新へ」で元に戻ります。そのまま文字を打っても、先に最新の画面に戻ってから Claude に届きます。PC とスマホで同じセッションを開いていると、両方の画面が一緒にスクロールします。Claude Code を全画面モード（`~/.claude/settings.json` の `"tui": "fullscreen"`）で使っているときは、tmux に履歴が残らないので、なぞった分をマウスのホイールとして Claude Code に送り、Claude Code 自身の画面をスクロールします（この場合「↓ 最新へ」は出ません）
  - 「履歴」で会話を最初から省略なしで読めます。Claude Code が保存している記録を使うので、ターミナルで縮められた長いコードや出力も全文が出ます。コードブロックは折り返して表示し、1つずつコピーできます。実行したコマンドと結果はタップで開きます。Codex のときと、「ターミナルの画面を見る」を押したときは、ターミナルの文字を出します
  - 「終了」で tmux セッションを止めます（確認あり）。会話の記録は Claude Code 側に残ります
  - A− / A+ で文字サイズ（スマホでは「⋯」の中。ブラウザ・履歴・終了も「⋯」の中です）
  - 「Skill」で使える Skill の一覧が出ます（下の「Skill」の節）
- **気づき**：タブのタイトルに入力待ちの数が出ます。開いていない別のプロジェクトが入力待ちになると、画面の上に小さく知らせが出ます。ページを閉じていても知りたいときは、下のプッシュ通知を使います
- WSL のターミナルから同じセッションに入るには: `tmux -L claude-deck attach -t <セッション名>`（`tmux -L claude-deck ls` で一覧）

## Codex（OpenAI Codex CLI）

プロジェクトを開くときに「Claude / Codex」を選べます。前に選んだほうが次も選ばれた状態で出ます。Codex で開いたプロジェクトは一覧に「Codex」と出ます。

- 先に WSL に Codex を入れてログインしておいてください（`./bin/claude-deck doctor` に入っているかが出ます。入っていなくても NG にはなりません）
- 「新しく始める」は `codex`、「続きから」は `codex resume --last`（そのフォルダでいちばん最近の会話）で起動します
- ターミナル・入力欄・キーの帯・スクロール・履歴・終了・ブラウザは Claude Code と同じように使えます
- **まだできないこと**：状態（作業中 / 入力待ち）は Claude Code の hooks が使えないので、画面の動きからの推測（「（推測）」と出ます）です。承認待ちは分からず、プッシュ通知も来ません（推測の状態では送らないため）。使用量の表・上限の通知・Skill の一覧は Claude Code のものなので、Codex のターミナルには出しません。承認・選択の大きなボタンは Claude Code の画面の形を読んでいるので、Codex では出ないことがあります

## 使用量（プランの上限の何％か）

一覧の上の行、ターミナルの右上、📊 の画面に、Claude Code の `/usage` と同じ「5時間枠と1週間の上限の何％を使ったか」とリセットの時刻を出します。70% から黄色、90% から赤になります。

- 数字は Claude Code がステータスラインに渡す `rate_limits` から取ります。`claude-deck install-hooks` が `~/.claude/settings.json` にステータスライン（`dist/statusline.js`）を登録し、Claude Code の画面の下にも「5h 23% · 週 41%」と出ます。自分のステータスラインを設定済みなら変えません（その場合は％は出ず、トークン数だけになります）
- Claude Code が応答するたびに更新されます。Pro / Max のログインでだけ出ます（API キーでは出ません）
- トークン数の表は「トークン数の内訳」にたたんであります

## 画像・定型文・変更

- **📎 画像を送る**：入力欄の左の 📎 で、スマホの写真やスクショを選ぶと、プロジェクトの `.claude-deck-uploads/` に置いて、入力欄に `@.claude-deck-uploads/…png` を入れます。そのまま文を足して送れば Claude が画像を読みます。大きい写真は長い辺 2000px の JPEG に縮めてから送ります。このフォルダは `.git/info/exclude` に足すので、git には入りません（`.gitignore` は触りません）。PNG・JPEG・WebP・GIF、15MB まで
- **定型文**：「Skill」のシートの上に、タップですぐ送る文が並びます（最初は「続けて」「テストを流して結果を教えて」「コミットして」など）。「編集」で1行に1つずつ書き換えられ、どの端末でも同じものが出ます
- **変更（差分）**：ターミナルの「差分」（スマホは「⋯」の中）で、コミットしていない変更をファイルごとに出します。タップで色つきの差分が開きます。新しいファイルは中身をそのまま出します。大きすぎる分は省きます

## clone の候補

「＋」の clone で、GitHub の自分のリポジトリ（新しく push した順）と、入っている組織の最近のリポジトリを候補に出します。URL 欄に打つと絞り込めて、タップで clone して開きます。取得済みのものは「取得済み・開く」と出て、タップでそのまま開きます。

- 一覧は gh CLI（`gh repo list`、`gh api user/orgs`）で読みます。gh にログインしていないと候補は出ません（URL を打っての clone はそのまま使えます）
- 10 分覚えておきます。「候補を読み直す」で読み直します。組織は 15 まで、1 つにつき最近の 30 件まで

## 企画から作り始める

[idea-manager](https://github.com/takoyakidath/idea-manager) の「作り始める」を押すと、リポジトリ名と企画書が入った確認画面が開きます。内容を確かめて「作り始める」を押すと、次を続けて行います。

1. `~/ghq/github.com/<owner>/<repo>` を作り、`git init`（main）して、企画書を `KIKAKU.md` に置く
2. gh CLI で GitHub に**非公開**リポジトリを作り、origin にする（チェックを外すと手元だけ。push はしません）
3. Claude Code を起動し、`KIKAKU.md` を読んで始めるよう最初の指示を渡す

途中で失敗したら、作ったフォルダは消すので同じ名前でやり直せます。リンクの形は `#/start?repo=…&plan=…` です。`&back=https://…` を付けると、始まったあとそのサイトの `/?started=<リポジトリ名>` に戻ります（企画サイトをホーム画面から開いているとき用）。このとき通知も送るので、押すと claude-deck のアプリでそのプロジェクトが開きます（iPhone ではリンクからホーム画面のアプリを開けないため）。リンクを開いただけでは何も作られません。

### 進み具合を企画のカードに出す

企画サイトの「設定」で接続コードを作り、WSL の中で次を実行して、claude-deck を起動し直します。

```bash
claude-deck connect-ideas   # 接続コードを貼る。やめるときは --off
```

- claude-deck から企画サイトへ送るだけなので、claude-deck を外に公開する必要はありません
- 送るのは、github.com のプロジェクトで開いているセッションの `owner/repo`・状態・その状態になった時刻だけです。Claude の発言やファイル名は送りません
- 状態が変わったときと、10分ごとに送ります。接続コードは `ideas.json`（権限 600）に保存します

## 入力欄の候補

スマホの入力欄の上に候補が出ます。タップすると入力欄に入ります（送信は自分で押します）。

- `/` で始めると、Skill（個人・このプロジェクト）、入れてあるプラグインのコマンド（`/codex:review` など。settings.json の `enabledPlugins` で切ってあるものは出しません）、よく使う組み込みのコマンド（`/compact` `/clear` `/model` など）の候補
- `@` のあとに打つと、このプロジェクトのファイル名の候補（git が見ているファイル。`.gitignore` されたものは出しません。git でないフォルダは浅くたどるだけ。中身は読みません）
- 入力欄が空のとき、Claude Code が自分の入力欄に薄く出している「次の一言の提案」を 💡 として出します（画面から読んでいるので、Claude Code の見た目が変わると出なくなることがあります）

## Skill

ターミナルの入力欄の左の「Skill」を押すと、そのプロジェクトで `/名前` として呼べる Claude Code の Skill の一覧が出ます。

- **出るもの**：
  - 個人の Skill：`~/.claude/skills/<名前>/SKILL.md`（`CLAUDE_CONFIG_DIR` を設定していればその下）
  - そのプロジェクトの Skill：`<プロジェクト>/.claude/skills/<名前>/SKILL.md`
  - 古い形のコマンド：`.claude/commands/<名前>.md`（個人とプロジェクトの両方）
  - 同じ名前があるときは Claude Code と同じく「個人がプロジェクトより、Skill がコマンドより」優先です。`user-invocable: false` の Skill は出しません
- **出ないもの**：プラグインの Skill（`/プラグイン名:Skill名`）、組み込みのコマンド、サブフォルダの `.claude/skills`、組織（enterprise）の Skill。これらはターミナルで `/` を打つと Claude Code 自身の一覧に出ます
- **選ぶと**：入力欄に `/名前 ` が入るだけで、送信はしません。引数のヒント（`argument-hint`）が入力欄の薄い文字に出るので、続けて書いて「送信」を押してください
- **入れる**：一覧の下の「Skill を入れる（/plugin）」で入力欄に `/plugin` が入ります。送信すると Claude Code 自身のプラグイン画面が開くので、そこでマーケットプレイスから入れてください。自分で作る Skill は `~/.claude/skills/<名前>/SKILL.md` を置くだけで、一覧を開き直すと出ます
- claude-deck は SKILL.md を読むだけで、書き換えたりダウンロードしたりはしません。Skill は Claude Code に渡す手順書なので、入れるのは中身を確かめたものだけにしてください

### Codex プラグイン（Claude Code から Codex を呼ぶ）

[Codex plugin for Claude Code](https://github.com/openai/codex-plugin-cc) を入れると、Claude Code から手元の Codex CLI でレビューや作業を頼めます。Skill のシートの一番上に Codex のボタンが出ます。

入れ方（WSL の Claude Code の中で一度だけ。Node.js 18.18 以上と、ChatGPT のプランか OpenAI の API キーが要ります）：

```text
/plugin marketplace add openai/codex-plugin-cc
/plugin install codex@openai-codex
/reload-plugins
/codex:setup
```

`/codex:setup` が Codex の入り具合とログインを確かめます。ログインがまだなら `!codex login` です。

| ボタン | 入力欄に入るもの | すること |
| --- | --- | --- |
| レビュー | `/codex:review --background` | 今の変更を Codex がレビューする（読むだけ） |
| 厳しめレビュー | `/codex:adversarial-review --background ` | 設計や前提を疑うレビュー。後ろに気になる所を書ける |
| 任せる | `/codex:rescue --background ` | 後ろに書いた作業を Codex に任せる |
| 状況 | `/codex:status` | 裏で動いている Codex の仕事の様子 |
| 結果 | `/codex:result` | 終わった仕事の結果 |
| 止める | `/codex:cancel` | 裏で動いている仕事を止める |

- ほかの Skill と同じく、入力欄に入るだけで送信はしません
- `--background` を付けているので、Codex が動いている間も Claude Code は使えます。終わったかは「状況」で見て、「結果」で中身を出します
- プラグインが入っているかは `~/.claude/plugins/installed_plugins.json` と `settings.json` の `enabledPlugins` を読んで見分けます。入っていなければ入れ方の 1 行目を入れるボタン、オフなら `/plugin` を開くボタンが出ます
- Codex の使用量は ChatGPT のプラン（または API キー）の Codex の枠から引かれます。claude-deck の使用量の画面には出ません
- プラグインの Codex は裏で動くので、途中の画面は見られず、Codex 自身の承認もスマホには出ません（決められたフォルダの中で承認を聞かずに動きます）。Codex の画面そのものを見たいときは、上の「Codex（OpenAI Codex CLI）」のとおりプロジェクトを Codex で開いてください

## ブラウザ（サイト操作）

Claude Code にサイトを操作させて、その画面をスマホで見たり、スマホから触ったりできます。

- サイトを開く・押す・書くのは Claude Code 自身です（Playwright MCP というブラウザ操作の道具を使います）
- claude-deck がするのは 3 つだけです：専用の Chromium を1つ起動しておく、その画面をスマホに映す、スマホのタップや入力をそのブラウザに渡す
- 普段の Chrome を使う「Claude in Chrome」（`claude --chrome`）は、公式に WSL では使えないので使いません

### 入れ方（WSL の中で一度だけ）

1. Chromium を入れる（足りないライブラリのために sudo のパスワードを聞かれます）
   ```bash
   npx -y playwright@latest install --with-deps chromium
   ```
2. `~/.config/claude-deck/config.json` に `"browserEnabled": true` を足して、claude-deck を起動し直す。`claude-deck doctor` で `OK  browser:` と出れば見つかっています
3. Claude Code に Playwright MCP をつなぐ（claude-deck のブラウザを使うように）
   ```bash
   claude mcp add --transport stdio --scope user playwright -- npx -y @playwright/mcp@latest --cdp-endpoint http://127.0.0.1:9333
   claude mcp list   # playwright が ✔ Connected になっていれば OK
   ```
   開いていたセッションは、一度「終了」して「続きから」で開き直すと使えるようになります
4. Claude に「example.com を開いて見出しを教えて」などと頼み、🌐 で画面を見ます

### スマホでの使い方

一覧の 🌐（ターミナルの画面では上の 🌐）で開きます。

- **画面をタップ**：その場所をクリック。**指でなぞる**：スクロール。**2本の指で広げる・縮める**：スマホの画面の中だけで拡大・縮小（ページそのものの大きさは変わりません。2本の指で動かせます。拡大中もタップとスクロールはそのまま使え、右下の「等倍」で戻ります。PC では Ctrl + ホイール）
- **下の欄に書いて「入力」**：いまカーソルのある欄に文字を入れます（日本語OK）。⏎ ⌫ Tab Esc ↑↓←→ のキーもあります
- **上の欄**：タブの切り替え、⟳ でタブ一覧を読み直し、＋ で新しいタブ。‹ 戻る、↻ 再読み込み、アドレス欄に書いて「開く」
- ログインや「人間ですか」の確認は、ここから自分で済ませてください。済んだら Claude に続きを頼みます

### 安全のために知っておくこと

- **専用のブラウザにする**：プロフィール（ログイン状態）は `~/.local/share/claude-deck/browser-profile`（権限 700）で、普段の Chrome とは別です。ログインは必要なサイトだけにして、メインの Google アカウントや、カードを保存したアカウントは入れないでください。フォルダを消すと全部ログアウトします
- **読んだページに仕込まれた指示に注意**：Claude はページの文章を読みます。そこに「これをして」と書かれていると、ログインしたまま動いてしまうおそれがあります。Claude Code が許可を聞く画面はオフにしないでください（`--dangerously-skip-permissions` とは組み合わせない）
- **DevTools のポート（127.0.0.1:9333）には鍵がありません**。この PC の上で動くプログラムなら、Windows 側を含めてこのブラウザを操作できます。外（Tailscale やインターネット）には出していません。スマホから届くのは、claude-deck にログインした WebSocket だけです
- claude-deck に入れる人は、このブラウザも操作できます（いまでも WSL のシェルを丸ごと触れるので、危なさの種類は同じです）
- スマホのアドレス欄と＋で開けるのは `http` と `https` だけです
- Ubuntu 24.04 などで「No usable sandbox」と出て起動しないときは、`"browserArgs": ["--no-sandbox"]` で動きます。Playwright も既定ではこの形で起動していますが、悪いページから PC を守る壁が1枚減ります
- 画面を PC でも見たいときは `"browserHeadless": false`（WSLg があれば Windows のデスクトップに窓が出ます）

### できないこと

- 2本指での拡大（画面は JPEG で送るので、小さい字はにじみます）
- スマホからのファイルのアップロード・ダウンロード、ページの文字のコピー
- 同時に見られるのは1タブ

## プッシュ通知

Claude が返事を終えたとき（入力待ち）と、承認を求めたとき（承認待ち）に、登録した端末へ通知します。
使用量の上限に当たって止まったときと、その5時間枠がリセットされたころにも通知します。

- **使用量の上限**：Claude Code が上限で止まると（hooks の `StopFailure`、`error` が `rate_limit`）、「使用量の上限」と5時間枠のリセット予定の時刻を通知し、その時刻（の1分後）に「5時間枠がリセットされました」ともう一度通知します。リセットの時刻は `~/.claude/projects` の記録からの推定です。週の上限に当たっていた場合は、時刻になってもまだ使えないことがあります。止まっている間は、一覧の使用量の行とターミナルの ⏱ が赤くなります。リセットを待つ予定はサーバーの中にだけ持つので、そのあいだにサーバーを再起動すると、リセットの通知は来ません。この通知を使うには、このバージョンにしてから `install-hooks` をもう一度実行してください（`StopFailure` を足すため）

- **iPhone**：iOS 16.4 以降で、Safari の共有から「ホーム画面に追加」し、**ホーム画面のアイコンから開いたときだけ**使えます。Safari のタブのままでは使えません
- **https が必要**です。`tailscale serve` の `https://...ts.net` の URL から開いてください（`http://localhost` では iPhone は登録できません）
- 一覧の右上の 🔔 から「この端末で通知をオンにする」→ 許可 →「テスト通知」で届くか確かめます。端末ごとに登録します
- 通知が来ないとき：そのプロジェクトのターミナルを画面に出している端末があると送りません（見ているので）。同じプロジェクトは 20 秒に1回まで（`pushCooldownSeconds`）。hooks を入れていないと送りません（推測の状態では送らない）
- 通知の本文には Claude の最後の返事の1行目が入ります。中身は暗号化されて Apple / Google などの配信サーバーを通るので、配信サーバーには読めません。入れたくなければ `pushIncludeMessage` を `false` にしてください
- 配信用の鍵（VAPID）は `~/.config/claude-deck/vapid.json`、登録した端末は `push-subscriptions.json` に保存されます（どちらも権限 600）。鍵を作り直すと、全端末で登録し直しが必要です
- Apple の配信サーバーが `BadJwtToken` で断る場合は、`pushSubject` に自分のメールアドレスを `mailto:` 付きで入れてみてください（既定は `mailto:claude-deck@example.com`）
- 送り先は Apple・Google・Mozilla・Microsoft の配信サーバーだけに限っています（ほかの URL への送信を頼まれても送りません）

## 設定

`~/.config/claude-deck/config.json`（無ければ既定値）。環境変数が優先されます。

| キー | 環境変数 | 既定 | 説明 |
|---|---|---|---|
| `host` | `CLAUDE_DECK_HOST` | `127.0.0.1` | 待ち受けアドレス。ループバック以外は `allowRemoteBind` が必要 |
| `port` | `CLAUDE_DECK_PORT` | `8787` | |
| `ghqRoot` | `CLAUDE_DECK_GHQ_ROOT` | `~/ghq` | |
| `defaultHost` | | `github.com` | 新規作成時の host フォルダ |
| `defaultOwner` | `CLAUDE_DECK_DEFAULT_OWNER` | ユーザー名 | 新規作成時の owner の初期値 |
| `tmuxSocket` | `CLAUDE_DECK_TMUX_SOCKET` | `claude-deck` | `tmux -L` の名前。普段の tmux とは別 |
| `claudeCommand` | `CLAUDE_DECK_CLAUDE_COMMAND` | `claude` | 起動コマンド（例 `claude --permission-mode acceptEdits`） |
| `codexCommand` | `CLAUDE_DECK_CODEX_COMMAND` | `codex` | Codex で開くときの起動コマンド。「続きから」は後ろに `resume --last` を付けます |
| `allowRemoteBind` | `CLAUDE_DECK_ALLOW_REMOTE_BIND` | `false` | |
| `allowedOrigins` | `CLAUDE_DECK_ALLOWED_ORIGINS`（カンマ区切り） | `[]` | 例 `["https://mypc.example-tailnet.ts.net"]` |
| `secureCookie` | | `auto` | `auto` は X-Forwarded-Proto が https の時だけ Secure を付ける（`always` / `never` も可） |
| `allowedTailscaleUsers` | `CLAUDE_DECK_ALLOWED_TAILSCALE_USERS`（カンマ区切り） | `[]`（オフ） | 入ってよい Tailscale のログイン名。上の「Tailscale のアカウントで絞る」 |
| `cloudflareAccessTeam` | `CLAUDE_DECK_CF_ACCESS_TEAM` | `""`（オフ） | Cloudflare Access のチーム名。`cloudflareAccessAud` と両方入れると、Access のトークンが無いリクエストは 403。上の「Cloudflare Tunnel で外から使う」 |
| `cloudflareAccessAud` | `CLAUDE_DECK_CF_ACCESS_AUD` | `""` | Access のアプリの AUD Tag |
| `cloudflareAccessEmails` | `CLAUDE_DECK_CF_ACCESS_EMAILS`（カンマ区切り） | `[]` | 通すメールアドレス（Access のポリシーに加えて、claude-deck でも確かめる） |
| `dockerSocket` | `CLAUDE_DECK_DOCKER_SOCKET` | `auto` | コンテナの画面が見る Docker。`auto` は `DOCKER_HOST`、rootless の `/run/user/<uid>/docker.sock`、`/var/run/docker.sock` の順。`off` で画面を出さない |
| `wsPingSeconds` | `CLAUDE_DECK_WS_PING_SECONDS` | `25` | WebSocket の生存確認の間隔。応えない接続は次の確認で切る |
| `sessionTtlSeconds` | `CLAUDE_DECK_SESSION_TTL_SECONDS` | `604800`（7日） | ログインの有効期間（60 以上） |
| `pollIntervalMs` | | `2000` | tmux の状態を見る間隔 |
| `idlePollAfterSeconds` | | `120` | だれも見ていない状態がこの秒数続いたら、見る間隔を延ばす |
| `idlePollIntervalMs` | | `30000` | だれも見ていないときの間隔 |
| `pushSubject` | `CLAUDE_DECK_PUSH_SUBJECT` | `mailto:claude-deck@example.com` | 配信サーバーに伝える連絡先（`mailto:` か `https://`） |
| `pushIncludeMessage` | `CLAUDE_DECK_PUSH_INCLUDE_MESSAGE` | `true` | 通知に Claude の返事の1行目を入れる |
| `pushCooldownSeconds` | | `20` | 同じプロジェクトから続けて通知しない秒数 |
| `browserEnabled` | `CLAUDE_DECK_BROWSER` | `false` | 専用の Chromium を起動する（上の「ブラウザ」） |
| `browserPort` | `CLAUDE_DECK_BROWSER_PORT` | `9333` | Chromium の DevTools のポート（127.0.0.1 だけ）。変えたら `claude mcp add` の `--cdp-endpoint` も合わせる |
| `browserCommand` | `CLAUDE_DECK_BROWSER_COMMAND` | `auto` | `auto` は Playwright が入れた Chromium、無ければ PATH の chromium / google-chrome |
| `browserProfileDir` | `CLAUDE_DECK_BROWSER_PROFILE_DIR` | `~/.local/share/claude-deck/browser-profile` | ログイン状態の置き場所 |
| `browserHeadless` | `CLAUDE_DECK_BROWSER_HEADLESS` | `true` | 窓を出さない |
| `browserArgs` | `CLAUDE_DECK_BROWSER_ARGS`（空白区切り） | `[]` | Chromium に足す引数 |
| | `CLAUDE_DECK_DATA_DIR` | `~/.config/claude-deck` | 設定と秘密ファイルの場所 |
| | `CLAUDE_DECK_PASSWORD_HASH` | | パスワードハッシュ（auth.json より優先） |

例:

```json
{
  "defaultOwner": "takoyakidath",
  "allowedOrigins": ["https://mypc.example-tailnet.ts.net"]
}
```

## 安全のためにしていること

- 既定で 127.0.0.1 だけで待ち受け。外へは tailscale serve が tailnet の中だけに出す
- パスワードは scrypt（12文字以上）、クッキーは HMAC 署名・HttpOnly・SameSite=Strict（https なら Secure）、有効期間 7 日
- ログインの失敗が続くと最大 15 分待たせる
- 「すべての端末からログアウト」で、発行済みのクッキーをまとめて無効にできる
- 任意で、Tailscale のログイン名で入れる人を絞れる
- Cloudflare Tunnel を使うときは、Cloudflare Access のトークン（署名・アプリ・期限・メール）を claude-deck でも確かめる。トンネルのトークンは権限 600 のファイルに置き、リポジトリには入れない
- 状態を変える API と WebSocket は Origin を確認（よそのページからの操作を拒否）
- hooks の受け口は別のトークンが必要
- clone できる URL は https / ssh / `git@host:` / `owner/repo` だけ（`ext::` や `file://` などは拒否）。`git clone -- <url>` でオプションとして解釈されないようにしている
- 秘密ファイルが他ユーザーから読める権限だと起動しない

## 開発

```bash
npm ci
npm run typecheck
npm test     # build してから、本物の tmux と偽の claude で結合テスト
```

## 確認できていること / できていないこと

- 確認済み（Linux コンテナ、tmux、Node 22）：だれも見ていないときに tmux を見る間隔を延ばし、次に開いたときに最新の状態を取り直すこと、使用量の集計（同じメッセージの重複を数えないこと、5時間枠・期間・プロジェクト・モデルごと）、上限の通知（`StopFailure` の `rate_limit` を手で送って、1回だけ届くこと・「入力待ち」と二重にならないこと・普通に終わったターンで解除されること）、`doctor` の「Windows 側への届き方」の表示（WSL の /proc をまねたファイルで確認）、ログイン、短いパスワードの拒否、すべての端末からのログアウト（古いクッキーとターミナルが切れる）、`Tailscale-User-Login` ヘッダーによる絞り込み（ヘッダーを手で付けたリクエストで確認）、Origin チェック、プロジェクト作成、tmux 起動と接続、WebSocket 経由の入出力とリサイズ、入力欄からの送信（日本語）、hooks による状態更新、終了と `--continue` での再開、hooks のインストール/削除、Skill の一覧（個人・プロジェクト・古い形のコマンドと優先順位、隠す設定）、Codex プラグインの見分け（入っている・オフ・入っていない・読めない、を手で作ったファイルで）、承認・選択の画面からボタンにする選択肢の読み取り（画面の文字の見本で確認）、Cloudflare Access のトークンの確認（手元で作った鍵で、署名・鍵の取り違え・アプリ・発行元・期限・メールの各ずれが 403 になること、WebSocket も同じ）、WebSocket の生存確認（応えなくなった接続が切られること）、トンネルのトークンの保存（権限 600、画面に出さない）、コンテナの画面（偽の Docker で、一覧・compose の名前・GPU の有無・ログの取り出しと色の記号の除去・おかしな ID の拒否・GET しか送らないこと）、ブラウザの起動・止まったときの再起動・タブ一覧・画面の中継とタップ/スクロール/文字/キーの受け渡し・http/https 以外を開かないこと（本物の Chromium の代わりに、同じ DevTools の呼び出しに答える偽物で確認）、プッシュ通知の送信（手元の https サーバーを配信サーバー役にして、暗号化された中身を復号して確認。見ている間は送らない、承認待ちは1回だけ、無効になった登録の削除）
- **未確認**：本物の Codex での起動と `resume --last`（確認環境に Codex が無く、Codex の代わりの偽物で確認）、Codex が動いている間に「Codex停止」にならないか（プロセス名 `codex` で見ています）、本物の上限に当たったときに `StopFailure`（`rate_limit`）が届くか（公式ドキュメントに沿って書いていますが、手元では上限に当たっていません）、5時間枠の推定と本当のリセット時刻のずれ、リセットの通知が実際に届くか（時間がかかるので自動のテストでは見ていません）、使用量の画面・一覧の行・ターミナルの「⋯」メニューの iPhone での見た目、Windows / WSL2 での常駐化の手順、`wsl.conf` の守りの設定を入れた実機での動き、メモリ使用量やファンの音の変化、Tailscale serve 越しの接続（Origin・Host の扱いと、`Tailscale-User-Login` ヘッダーが付くかどうかを含む）、iPhone Safari での見た目と操作（日本語入力、キーボード表示時のレイアウト）、Skill の一覧が本物の Claude Code の `/` の一覧と食い違わないか、Skill シートと Codex のボタンの iPhone での見た目、本物の Codex プラグインと Codex CLI での動き（`installed_plugins.json` の形は本物で見ていないので、`plugins` の下に `codex@…` の名前がある、という最低限の見方にしています）、承認ボタンと一覧の並びの iPhone での見た目、本物の承認画面での読み取り、本物の Claude Code の入力欄の提案の読み取り（灰色の文字で判定しています）と、組み込みのコマンドの一覧が本物と食い違わないか、本物の Claude Code の hooks のイベント（公式ドキュメントに沿って書いていますが、手元のバージョンでは未確認）、実際の git clone、本物の配信サーバー（Apple / Google）経由の通知と、iPhone での登録・表示・タップで開く動き、本物の Cloudflare Access と cloudflared を通した接続（Access のログイン、期限切れでの読み込み直し、iPhone のホーム画面のアプリでの動き）、スマホを戻したときのつなぎ直し、本物の Docker（rootless）と GPU で動くこと、コンテナの画面の iPhone での見た目

## ライセンス

MIT。詳しくは [LICENSE](LICENSE) を見てください。

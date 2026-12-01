# デスクトップ版の構成

bunri のデスクトップ版が、どういう部品で出来ていて、なぜその形なのかをまとめる。
コードを触る人が、変えてよいところと変えてはいけない約束ごとを見分けられるようにするための文書。

## 全体像

```
bunri.app (Tauri v2)
├─ WebView: web-ui (React) をアプリに同梱して表示
│     ├─ HTTP ──► Python sidecar (FastAPI。127.0.0.1 の空きポート)
│     └─ Tauri command ──► Rust (接続先とトークンを受け取る / 起動の進み具合を聞く / 再生を頼む)
├─ Rust (src-tauri/): 窓の生成、初回セットアップ、sidecar の起動・監視・終了、
│                     プロジェクトのファイルの保存・開く (ダイアログ)、閉じる前の確かめ、
│                     音の再生 (audio-engine/ の engine を cpal で鳴らす)
└─ Python sidecar (backend/): demucs / basic-pitch / librosa / fluidsynth / dawdreamer
```

Python (AI・音声処理)、Web (画面)、Rust (ネイティブ) が、それぞれ得意な部分だけを持つ。
製品としての形はデスクトップアプリだけ。ブラウザで開く版と Docker は廃止した。
開発用に、画面をブラウザで開く経路 (Vite の開発サーバ + `backend/run_web.py`) だけを残してある
(「開発用のブラウザ起動」の節)。

| 決めたこと | 理由 |
|---|---|
| ネイティブ側は Tauri (Rust) | 後で低レイテンシの音声エンジン (cpal / midir) を同じ場所に書ける。Electron だと C++ アドオンになる |
| Python を残す | 音源分離と採譜のライブラリは Python にしか無い。ここが bunri の中身 |
| Python を PyInstaller で固めない | torch 込みで数 GB になる。`uv` のバイナリだけを同梱し、初回起動時に依存を入れる |
| 画面は FastAPI から配らず Tauri に同梱 | Python がまだ入っていない初回起動時に、セットアップの進み具合を出す必要がある |

検討して捨てた案: Electron (上記)、pywebview (Rust の置き場が無い)、
純 Rust や JUCE での書き直し (demucs と basic-pitch を失う)。

## 起動の流れ

1. **Rust が起動方法を決める** (`src-tauri/src/sidecar.rs` の `LaunchConfig`)
   - `tauri dev`: 開発機の `uv run` で、リポジトリの `backend/` をそのまま起動する
   - 配布物: 下の 2〜3 を行う
2. **セットアップ** (配布物のみ): 同梱した `uv` で `uv sync --frozen --no-dev` を実行し、
   アプリのデータ置き場に Python 3.11 と依存を入れる。出力を画面に流す。
   毎回の起動で実行するが、揃っていれば 0.1 秒で終わり、ネットワークも使わない。
   `uv sync` は済んだぶんを飛ばすので、途中で落ちても次回の起動で続きから入る。
   成功したら、使った `uv.lock` の指紋を `runtime/setup-done` に書く。この印が同梱の指紋と
   合わないとき (初回、途中で落ちた、アプリの更新) は、時間がかかる旨を画面に出す
3. **sidecar の起動**: 作った環境の Python で `backend/run_web.py --sidecar` を起動する
4. **画面**: `web-ui/src/lib/api.ts` の `initBackend()` が Rust の `backend_info` を呼び、
   sidecar が待ち受けを始めるまで待つ。その間 `boot_status` を 0.5 秒おきに聞いて進み具合を表示する。
   起動できなかったときは理由と「再試行」を出す（押すと下の `restart_backend` で起動し直す）
5. **起動したあと**: 画面は sidecar が止まっていないかを見張る（下の「sidecar が止まったとき」）

## 約束ごと (変えるときは両側を一緒に変える)

### ポートは Python 側が決める

`run_web.py --sidecar` は空きポート (`--port 0`) で待ち受け、標準出力の最初の行に
`{"event": "listening", "port": N, "pid": P}` を出す。Rust はそれを読む。
Rust が空きポートを選んで渡すと、起動までの間に他のプロセスに取られることがある。

### API には鍵がかかっている

Rust が起動ごとに乱数のトークンを作り、環境変数 `BUNRI_TOKEN` で sidecar に渡す。
画面は全リクエストのヘッダ `X-Bunri-Token` にそれを付ける。トークン無しは 401。
127.0.0.1 で待っていても、同じ PC のブラウザで開いた別サイトから叩けるため。
CORS は `BUNRI_ALLOWED_ORIGINS` (アプリの origin) だけ許す。

- `<audio src>` と `<a href download>` はヘッダを付けられないので、クエリ `?token=` でも受け付ける。
  画面側は `backendUrl()` を通す。uvicorn のアクセスログは URL をそのまま出すので、`run_web.py` がログの
  `token=` の値を `***` に伏せる（`RedactTokenFilter`）
- `BUNRI_TOKEN` が無いとき (開発用の起動とテスト) は、トークンも CORS も足さない
- **画面から API を呼ぶときは、必ず `apiFetch` / `backendUrl` を通す。** 素の `fetch('/api/...')` は
  開発用のブラウザ起動では動くが、デスクトップアプリでは接続先もトークンも付かず失敗する

### sidecar を孤児にしない

Rust は sidecar の標準入力をパイプで握ったままにする。sidecar は標準入力が EOF になったら、
自分と自分が起動した子プロセス (demucs の実行など) をまとめて終わらせる。
アプリが強制終了されても、OS がパイプを閉じるので同じように終わる。
通常の終了時は、Rust が先にパイプを閉じ、3 秒待っても終わらなければ kill する。

sidecar は、終わる前に、動いているジョブ (下の「時間のかかる処理」) を止めて書きかけの出力を消す。
片付けに使うのは 1.5 秒まで (アプリが kill しに来る 3 秒より短くしてある)。
Demucs の子プロセスも同じ仕組みで sidecar を見張っていて、sidecar が強制終了されたら自分で終わる。

セットアップ中 (`uv sync` の実行中) は事情が違う。通常の終了なら Rust が `uv` をプロセスグループごと
kill するが、アプリが強制終了された場合、`uv` は親が居なくなったことに気づかず、ダウンロードを
最後まで続けてから終わる。害は無い (次回の起動はその続きから入る) が、プロセスはしばらく残る。

### sidecar が止まったとき

起動したあとに sidecar が落ちる (メモリ不足、ライブラリの異常終了など) と、画面の操作は黙って失敗し続ける。
そこで画面が見張り、利用者が起動し直せるようにする。

- **見張り** (`web-ui/src/lib/health.ts`): 5 秒おき (画面が隠れている間は 15 秒) に `boot_status` と
  `GET /api/health` (軽い応答だけ) を聞く。API の呼び出しが届かなかったとき (`apiFetch` の失敗) は、次の回を待たずに
  すぐ確かめる。一瞬の取りこぼしで知らせないよう、応答が無ければ 0.8 秒後にもう 1 回だけ確かめる
- **知らせ** (`components/HealthBanner.tsx`): 画面の上に重ねるが、操作は止めない (モーダルにしない)。トラックやノートは
  画面の側に在るので、止まっている間も編集はできる。「再起動」を押すと、Rust のコマンド `restart_backend` を呼ぶ
- **起動し直し** (`src-tauri/src/sidecar.rs` の `Sidecar::restart`): 初めの起動と同じ手順 (配布物ではセットアップから) で、
  新しい sidecar を起動する。**ポートを Python 側が決める・トークンを起動ごとに作る・標準入力を握る** の約束はそのまま。
  ポートとトークンは新しくなるので、`restart_backend` は待ち受けを始めるまで待って新しい接続情報を返し、画面は
  `apiFetch` / `backendUrl` の接続先を差し替える (`restartBackend`)。動いている sidecar を起動し直すときは、前の sidecar を
  起動スレッドの中で終わらせてから起動する (標準入力を閉じ、3 秒で kill)
- **世代**: 起動し直すたびに世代を 1 つ進める。前の sidecar の起動スレッドが遅れて「終了した」と書き込んだり、
  新しい sidecar を取り上げたり (終了の後始末) しないよう、状態の書き込みと子プロセスの預け入れは、いまの世代のときだけ行う
- **ほかの窓**: ツールの画面 (別の窓) も同じ見張りを持つ。片方が起動し直したら、もう片方は `boot_status` が起動中・
  待ち受け中であることを見て、`backend_info` で新しい接続情報を受け取り直すだけにする (2 回起動し直さない)
- **ジョブ**: 起動し直すと、ジョブの記録は消える。画面は見張っていたジョブを失敗として終わらせる (docs/jobs.md)
- **開発用のブラウザ起動**: 画面からは起動し直せないので、知らせに `make dev-web` を起動し直すよう案内する。
  応答が戻れば知らせは消える
- 起動方法を決められなかった (同梱物の場所が分からない、など) ときと、アプリの終了中は、起動し直さずに理由を返す

自動では起動し直さない。落ちた原因が続いていると、起動と異常終了を繰り返すことになるため (利用者が押したときだけ)。

### アプリの中には書き込まない

署名の封印が壊れるので、`bunri.app` の中には何も書かない。書き込む先はすべてデータ置き場。

| 場所 (mac) | 中身 |
|---|---|
| `bunri.app/Contents/MacOS/uv` | 同梱した `uv` (版とハッシュは `scripts/prepare-desktop.mjs` で固定) |
| `bunri.app/Contents/Resources/runtime/` | `backend/` と `pyproject.toml` / `uv.lock` (読み取り専用) |
| `~/Library/Application Support/io.github.suwakei.bunri/runtime/` | Python 本体、venv、uv のキャッシュ、`.pyc` |
| `~/Library/Application Support/io.github.suwakei.bunri/data/` | `uploads/` `results/` `projects/` (以前の形式) `work/` (作業中のプロジェクトの写し) `recovery/` (保存していない変更の、復旧用の写しと目印。下の「自動保存と、落ちたときの復旧」) `soundfonts/` `models/` (追加の分離モデル) `recent-projects.json` (最近使ったプロジェクト) (`BUNRI_DATA_DIR`) |
| 利用者が選んだ場所 (既定は `~/Documents/bunri/`) | 保存したプロジェクト (`.bunri`)。書くのは Rust だけ (下の「プロジェクトのファイル」) |
| `~/.cache/huggingface/` `~/.cache/torch/` | 音源分離のモデル (ライブラリの既定の置き場のまま)。Demucs が自分で取りに行けない追加のモデルだけは、上の `data/models/` に入る (`backend/stem_models.py`) |

Python 側は、データの場所を `audio_utils.data_dir()` から引く。パスを直書きしない。
外から受け取ったファイル名は `audio_utils.safe_join()` を通す。

## music フォルダの曲一覧

最初の画面では、ファイルを選ぶ「曲を取り込んで始める」に加えて、`music/` 直下の音声を一覧表示する。
開発時は起動したターミナルの場所によらずリポジトリ直下の `music/`、配布物では macOS の `.app` と同じフォルダの
`music/`（それ以外は実行ファイルと同じフォルダの `music/`）を読む。フォルダが無ければ空の一覧になる。
署名されたアプリの内部へ音源をコピーする必要はない。

- Rust (`src-tauri/src/music.rs`) の `music_list()` は `{name: string}[]`、`music_read({name})` は音声のバイト列を返す。
  対応形式は WAV / MP3 / FLAC / OGG / M4A / AAC / AIF / AIFF（拡張子の大小は区別しない）。
- 下位フォルダ・隠しファイル・シンボリックリンクは一覧に出さない。読み込みは同じ範囲に限り、任意のパスは受け取らない。
  `music/` 自体がシンボリックリンクの場合も読み込まない。ファイル操作は別スレッドで動かす。
- 画面は受け取った音声を `File` にして、ファイル選択と同じ曲の取り込み処理へ渡す。
  Python sidecar にデータ置き場の外を読ませない。
- 一覧の更新は画面の「一覧を更新」で行う。消えた曲や読み込み失敗は画面に理由を表示する。

## プロジェクトのファイル

プロジェクト (`.bunri`。形は [song-chart-design.md](song-chart-design.md)「プロジェクトの保存」) は、利用者が選んだ場所に保存する。
ダイアログは Tauri 公式の `tauri-plugin-dialog` (`=2.8.4`、MIT/Apache-2.0) を **Rust から**出す。

### 誰がどこを読み書きするか (変えるときは両側を一緒に変える)

| 誰が | 読み書きする場所 |
|---|---|
| sidecar (Python) | データ置き場の中だけ。保存は `work/<token>.bunri` (作業用の写し) に書いて名前を返す。開くのは `work/` に置かれた写しだけ |
| Rust (`src-tauri/src/project.rs`) | 利用者が選んだ場所と `work/` の間で写す。写してよい行き先は「この起動でダイアログで選ばれた場所」と「最近使ったプロジェクトに在る場所」(これもダイアログで選ばれたものだけが入る) だけ。拡張子は `.bunri` だけ。写しの名前は 24 桁の 16 進だけ (パスの区切りを含められない) |
| 画面 (WebView) | パスを Rust に渡すだけ。ファイルの中身には触らない。ダイアログの権限 (`dialog:*`) は渡していない (`capabilities/` に足していない) |

- 保存: 画面が文書と音声を sidecar に送る → sidecar が `work/` に書く → 画面が `project_pick_save` (初めて・別名で保存のときだけ) →
  `project_commit(token, path)` → Rust が同じフォルダの別名に写してから置き換える (書きかけを利用者のファイルとして残さない)
- 開く: `project_pick_open` (ダイアログ) か `project_open_recent(path)` (一覧に在るものだけ) → Rust が `work/` に写す →
  画面が sidecar の `POST /api/project/open/{token}` を呼ぶ。古い形式の写しは sidecar が v2 に上げる (利用者のファイルはそのまま)
- 最近使ったプロジェクト: Rust がデータ置き場の `recent-projects.json` に持つ (12 件まで。外せる。無くなったファイルは `exists: false`)
- 作業用の写しは「データの整理」で消せる (開いているものは残す)。sidecar の起動では消さない
- 保存していない変更は、sidecar がデータ置き場の `recovery/` に復旧用の写しとして持つ (下の「自動保存と、落ちたときの復旧」)。
  利用者が選んだ場所のファイルは、自動では書き換えない

**なぜこの形か**: sidecar の API に任意のパスを受け取らせると、API の鍵を持つ画面が乗っ取られたとき (XSS など)、利用者の
どのファイルでも上書きできてしまう (`~/.zshrc` など)。パスの検査を sidecar に足しても、何が「利用者が選んだ」かを sidecar は知らない。
ダイアログを出したのは Rust なので、Rust が選ばれた場所を覚え、そこにだけ写す。sidecar は今までどおり「データ置き場の外に触らない」。
検討して捨てた案: 画面からダイアログを出してパスを sidecar に渡す (上の理由)、Rust と sidecar の間に別の鍵を作って許可したパスを
sidecar に教える (鍵と HTTP の呼び出しが Rust に増える。写すだけなら Rust で足りる)、ファイルの中身を画面経由で運ぶ (100 MB を超える)。

開発用のブラウザ起動 (Rust が無い) では、名前を尋ねてデータ置き場の `projects/` に置く (`POST /api/project/library/save`)。
一覧もそこから作る。ブラウザのテストはこの経路で、保存・開く・以前の形式・確かめを通す。

### 保存していない変更と、閉じる前の確かめ

画面が `document_state(dirty, title)` で、窓の題名 (「曲名 ● — bunri」) と保存していない変更の有無を Rust に知らせる。

- メインの窓を閉じる (`CloseRequested`) / ⌘Q (`RunEvent::ExitRequested` で `code` が無いもの) とき、変更が在れば止めて、
  イベント `close-requested` (`{quit}`) を画面に送る。画面は「保存 / 保存しない / キャンセル」を尋ね、保存か保存しないなら
  `close_confirmed(quit)` を呼ぶ。Rust は印を下ろしてから閉じる (終える)
- 判断は `DocumentState::decide_close` (Rust のテストで確かめる)。画面が何も知らせていない (起動中など) ときは止めない
- 開く・新しいプロジェクトの前の確かめは、画面だけで行う (`lib/project-actions.ts` の `confirmDiscard`)
- 開発用のブラウザ起動では、タブを閉じる前の確かめ (`beforeunload`) は付けていない (製品の形ではなく、テストの再読み込みを妨げるため)

`.bunri` をダブルクリックして開く (ファイルの関連付け) は、まだ入れていない (`tauri.conf.json` の `fileAssociations` と、起動時に渡された
パスを受けて開く仕組みが要る)。

### 自動保存と、落ちたときの復旧

利用者が保存するまで何も残らないと、アプリや sidecar が落ちたときに、打ち込みと学習の記録が消える。そこで、保存していない変更が
在るあいだ、画面がときどき「復旧用の写し」を残す (`web-ui/src/lib/autosave.ts`、`backend/project_store.py`「落ちたときの復旧」)。

- **利用者のファイルは、自動では書き換えない。** 書くのはデータ置き場の `recovery/` だけ。利用者のファイルに入るのは、
  これまでどおり利用者が保存したときだけ。題名の「●」も、いま開いているプロジェクトの情報 (場所・作業用の写しの名前) も、
  元に戻す履歴も、自動保存では変わらない
- **置き場と目印は sidecar が持つ。Rust は変えていない。** デスクトップ版でも開発用のブラウザ起動でも同じに動き、ブラウザのテストで
  確かめられる。`recovery/` には、写し 1 つ (`<token>.bunri`) と目印 (`recovery.json`: プロジェクトの名前、デスクトップ版の
  利用者のファイルの場所 `path`、ブラウザ起動の `projects/` の中の名前 `file`、写しの名前 `token`、書いた時刻 `saved_at`) が入る。
  `path` は覚えておくだけで、sidecar は開かない (「誰がどこを読み書きするか」は変わらない)
- **書く流れ**: 保存と同じく、画面が文書と音声を送って `work/<token>.bunri` に書かせ (`POST /api/project/document`)、
  `POST /api/project/recovery` でそれを復旧用の写しにする。sidecar は写しを `recovery/` へ移し (写さない。大きなプロジェクトを
  自動保存のたびに 2 つ持たないため)、目印を一時ファイルから rename で差し替え、そのあとで前の写しを消す。どの瞬間に落ちても、
  目印は中身のそろった写しを指している。移したあとも、その名前を `base` に指定すれば音声をそこから写せるので、
  自動保存で送った音声は、次の自動保存でも利用者の保存でも送り直さない
- **いつ書くか**: 最後の変更から 30 秒、変更が続いていても、まだ書いていない最初の変更から 2 分 (`AUTOSAVE_IDLE_MS` /
  `AUTOSAVE_MAX_WAIT_MS`)。書かないほうがよい状況では、5 秒おきに書けるようになるのを待つ:
  - 再生中: 音の途切れを避けて待つ。ただし、まだ書いていない最初の変更から 5 分 (`AUTOSAVE_PLAYING_MAX_WAIT_MS`) 経ったら、
    再生中でも書く。練習画面で区間ループを回しながら打ち込むのがいちばん長い使い方なので、止めるまで何も残らない、にはしない
  - MIDI のリアルタイム録音で弾いている最中 (録音前のカウントと、最後に鍵盤を押して・離してから 3 秒以内): 弾いた位置を
    ずらさないよう、5 分を過ぎても待ち、弾く手が止まった合間 (再生中の扱いに戻る) に書く。弾き続けていても、10 分
    (`AUTOSAVE_RECORDING_MAX_WAIT_MS`) で書く。区間ループの周の切れ目は使っていない (再生エンジンに手を入れずに分かるのは、
    鍵盤の操作の時刻のほう。弾いていない合間なら、周の途中でも録音を乱さない)
  - ドラッグの途中・時間のかかる処理 (ジョブ) の最中・sidecar に届かないあいだ: どれだけ経っても書かない (どれも、じきに終わる)
  - 利用者の保存・開く操作とは重ねない (途中の自動保存はそこでやめ、止まってから利用者の操作を通す。預かった音声を取り合わないため)
- **再生中に書くときの負荷**: 画面の側の仕事は、文書 (JSON) を作って送ることだけ。音声は、元のバイト列を AudioBuffer ごとに
  覚えていて (`lib/audio-sources.ts`)、ハッシュも Blob ごとに 1 度しか計算しない (`lib/project-file.ts` の `hashOf`)。元のバイト列の
  無い音声を浮動小数の WAV に書き出すのも、音声ごとに 1 度だけ (3 分のステレオで 30 ms ほど。Node で測った値)。2 回目からの
  自動保存は、音声を書き出し直さず、送り直しもしない。FLAC にする・写しを書く仕事は sidecar の側で、画面を塞がない
- **いつ消すか** (`DELETE /api/project/recovery`): 保存できたとき、元に戻して保存したときと同じになったとき、「保存しない」を選んで
  別のプロジェクトを開いた・新しくした・窓を閉じたとき。つまり、正しく手放した変更は、次の起動で尋ねない。窓を閉じるときは、
  消してから `close_confirmed` を呼ぶ (3 秒待って消せなければ、そのまま閉じる)
- **起動したとき**: 画面が `GET /api/project/recovery` を 1 回だけ確かめる (届かないあいだは、間を空けながら待つ)。残っていれば
  「前回、保存していない変更が残っています」の窓で、名前と書いた時刻を出して尋ねる。答えが出るまでは、自動保存は書かない
  (前回の復旧用の写しを上書きしないため)。「続きを開く」は `POST /api/project/recovery/open` で新しい作業用の写しを作らせて開き、
  名前・`path`・`file` を元のまま戻して、**保存していない変更として**開く。復旧用の写しは、保存するか捨てると決めるまで残す
  (もう一度落ちても続きを開ける)。「捨てる」は消す
- **続きを開いたあとの保存**: ⌘S は元のファイルへ入る (`project_commit(token, path)`)。Rust が書き込みを許すのは、ダイアログで
  選ばれた場所と最近使ったプロジェクトに在る場所だけなので、元の場所が最近使ったプロジェクトから外れていたときは、場所を戻さない
  (保存のときに、初めての保存と同じく保存先を尋ねる)。目印が書き換えられていても、Rust の決まりの外には書けない
- データの整理 (`project_store.cleanup`) は `recovery/` に触らない。使用量の一覧には「保存していない変更の控え」として出る
- 復旧の置き場は、データ置き場に 1 つだけ。同じデータ置き場で bunri を 2 つ起動すると、後から書いたほうの変更だけが残る (取り合う)
- 開発用のブラウザ起動では、タブを閉じる・再読み込みは「落ちた」のと同じに見える (閉じる前の確かめが無いため)。
  ブラウザのテスト (`e2e/autosave.spec.ts`) は、これで復旧を確かめる

テストから間隔を変える口は、ブラウザの保存領域の `bunri-autosave` (`off` か `{"idleMs": …, "maxWaitMs": …}`。
ほかに `retryMs` `playingMaxWaitMs` `recordingMaxWaitMs`)。
ブラウザのテストは、普段は `off` にしている ([ui-testing.md](ui-testing.md)「テストを足すとき」)。本物の窓のテスト (`make e2e-desktop`) は
既定の間隔のまま動く。

### テスト用のビルドで

WebDriver はネイティブのダイアログ (NSSavePanel / NSOpenPanel) を操作できない。機能 `e2e` のときだけ、ダイアログを出さずに環境変数
`BUNRI_E2E_SAVE_PATH` / `BUNRI_E2E_OPEN_PATH` の場所が選ばれたことにする (`src-tauri/src/e2e.rs` の `dialog_path`)。テストは一時ディレクトリの
中を渡す。それ以外 (写してよい場所の確かめ、最近使ったプロジェクト、閉じる前の確かめ) は配布物と同じに動く。

## 時間のかかる処理

音源分離・分解・カルテ・採譜は、sidecar の中で「ジョブ」として 1 つずつ動く。画面は API に `?async=1` を
付けて始め、`GET /api/jobs/{id}` で進み具合 (ステージの名前、分かるときは割合) を聞き、
`POST /api/jobs/{id}/cancel` でやめる。`?async=1` を付けない従来の呼び方も、そのまま使える。

- 重い処理は同時に 1 つ。動いている間の開始は 409 で断り、何が動いているかを返す
- Demucs は子プロセスなので、キャンセルで kill できる。Python の中で動く解析は、ステージの切れ目でしか止まらない
- ジョブの API も、ほかの API と同じくトークンで守られる

API の約束、どのステージで割合が出るか、キャンセルで止まらないものは [jobs.md](jobs.md) にまとめてある。

## 開発用のブラウザ起動

画面をブラウザで開いて直すとき、またはブラウザを自動操作してテストするときの経路。製品の形ではない。

- バックエンド: `uv run python backend/run_web.py --port <N>`。トークン無しで API だけを待ち受ける
- 画面: `cd web-ui && npm run dev`。Vite の開発サーバが画面を出し、`/api` をバックエンドへ中継する
  (中継先のポートは環境変数 `BUNRI_API_PORT`)
- この経路では、ネイティブ側 (Rust) の機能は動かない: API キーのキーチェーン保存、MIDI のネイティブ入力、
  別窓、初回セットアップ、Rust の engine での再生。画面側は `isDesktop()` で見分けて、ブラウザで出来る範囲に切り替える
  (再生は Web Audio で鳴らす)
- `scripts/dev-web.mjs` で起動したときは、画面にデスクトップ版と同じ CSP を掛ける (`tauri.conf.json` から
  起動のたびに読む。`scripts/desktop-csp.mjs`)。違いは、Vite が埋め込むスクリプトの nonce、自動再読み込みの
  接続 (`ws:`)、違反の知らせ先 (`report-uri`) を足したことだけ。CSP を変えたら、ブラウザのテスト (`make e2e`) で
  違反が無いことまで確かめられる

## 窓を自動操作するテスト

本物の窓 (WKWebView) をプログラムで操作するテスト (`make e2e-desktop`、[ui-testing.md](ui-testing.md))。
mac の WKWebView には、ブラウザのような外から操作する口 (WebDriver) が無い。Tauri 公式の `tauri-driver` も
mac には対応していない。そこで、**テスト用のビルドだけ**、アプリの中で WebDriver サーバを動かす。

- 使うもの: `tauri-plugin-wdio-webdriver` (Rust のプラグイン。WebdriverIO の公式、MIT)。版は `=1.5.1` で固定
- テスト側は npm のクライアントを入れず、W3C WebDriver の HTTP の API を直接呼ぶ (`web-ui/e2e-desktop/webdriver.ts`)
- 機能 `e2e` (Cargo の feature) を付けたときだけ入る。付けるのは `web-ui/e2e-desktop/build.mjs` だけ

### 守ること (配布物に WebDriver サーバを入れない)

WebDriver サーバには認証が無い。同じ PC のプロセスなら誰でも窓を操作し、任意の JavaScript を実行できる
(= sidecar のトークンも読める)。**配布物には絶対に入れない。** 次の 4 重で止めている:

1. 依存は `optional = true` で、機能 `e2e` は `default` に入れない (`Cargo.toml`)。既定のビルドには
   プラグインのコードが入らない (`cargo tree -i tauri-plugin-wdio-webdriver` が「見つからない」になる。`make lint` で確かめる)
2. release ビルドで機能 `e2e` を付けると、`compile_error!` でビルドが止まる (`src-tauri/src/lib.rs`)。
   `tauri build` (配布物) は release なので、誤って `--features e2e` を付けても配布物はできない。
   プラグインの登録自体も `#[cfg(all(feature = "e2e", debug_assertions))]` の中にある
3. 設定ファイルからの混入を Rust のテストで止める (`lib.rs` の `配布物の設定では_webdriverの機能が有効にならない`):
   `default` に `e2e` が無い、`tauri.conf.json` の `build.features` に `e2e` が無い、窓の権限 (`capabilities/`) に
   プラグインの権限が無い (プラグインの既定の権限は空なので、足す必要も無い)
4. デスクトップの e2e のワークフロー (`.github/workflows/desktop-e2e.yml`。手で起動したときだけ走る) で、
   既定の依存にプラグインが無いことと、release + `e2e` のビルドが失敗することを確かめる。
   前者は `make lint` でも確かめる

### テスト用のビルドで変わること

機能 `e2e` のときだけ、次のように動く (`src-tauri/src/e2e.rs`)。どれも、利用者のデータに触れないためと、
テストが確かめやすくするため。

| 何が | どう変わるか | なぜ |
|---|---|---|
| 画面 | 配布物と同じく、同梱した画面を `tauri://localhost` で出す (CSP も同じ) | 本物と同じ条件で確かめるため |
| sidecar の起動 | 開発時と同じく、リポジトリの `backend/` を開発機の `uv run` で起動する (`sidecar.rs` の `for_e2e`)。CORS の許可先は `tauri://localhost` だけ | 配布物の起動方法 (アプリのデータ置き場に `uv sync`) だと、利用者のデータ置き場に触れ、毎回 torch を入れ直すことになる |
| データの置き場 | テストが環境変数 `BUNRI_DATA_DIR` で一時ディレクトリを渡す | 利用者の `uploads/` などを汚さない |
| WebView の保存領域 | 使い捨て (incognito)。localStorage は毎回空から始まる | 開発用の `tauri dev` と実行ファイル名が同じで、そのままだと保存領域を共有してしまう |
| キーチェーン | 起動時に読まない。API キーの保存・削除は、別の項目名 (`<識別子>.e2e`) に向ける | 利用者の本物のキーに触れない。テストは偽のキーを環境変数で渡す |
| 書き出したファイル | 環境変数 `BUNRI_E2E_DOWNLOAD_DIR` の場所に保存する | `~/Downloads` に書かない |
| プロジェクトの保存・開くのダイアログ | 出さずに、環境変数 `BUNRI_E2E_SAVE_PATH` / `BUNRI_E2E_OPEN_PATH` の場所を使う | WebDriver はネイティブのダイアログを操作できない。`~/Documents` に書かない |
| 再生の音 | 環境変数 `BUNRI_E2E_AUDIO_SILENT=1` のとき (テストの起動が渡す)、Rust の engine が作った音に 0 を掛けてからデバイスへ渡す。出力デバイスを開くところから位置を送るところまでは、配布物と同じに動く | テストを回している機械のスピーカーから音を出さない |
| 記録 | CSP の違反と、捕まえられなかった例外を `window.__bunriE2E` に記録する (画面の読み込みより前に入れる) | テストが、起動の途中で起きた違反まで拾えるように |
| WebView の UI の受け手 | プラグインが WKWebView の UI の受け手 (WKUIDelegate) を自分のものに差し替える | `alert()` などをテストから扱うため。代わりに、別窓 (ツール・使い方)、ファイルを選ぶ画面、マイクの許可の確認は、テスト用のビルドでは配布物と同じには動かない ([ui-testing.md](ui-testing.md) の「確かめられない範囲」) |

### 選んだ理由と、検討して捨てた案

| 候補 | 判断 |
|---|---|
| `tauri-plugin-wdio-webdriver` 1.5.1 (採用) | WebdriverIO の公式 (github.com/webdriverio/desktop-mobile)、MIT。2026-05 に公開、月に 1〜2 回の更新、crates.io で 41 万ダウンロード (直近 90 日 37 万)。127.0.0.1 だけで待ち受け、ポートは環境変数で変えられる。mac (WKWebView) に対応 |
| `@wdio/tauri-service` (npm。上のプラグインを使う WebdriverIO の仕組み) | 不採用。アプリの起動を受け持つが、環境変数 (データ置き場、偽の Claude) を渡す設定が無く、sidecar まで終わったかの確認もできない。`@wdio/cli` などを含め依存が多い |
| `webdriverio` (npm のクライアント) 9.31.9 | 不採用。試したが、200 を超える依存 (ブラウザや FTP のダウンロードなど、ここでは使わないもの) が入り、そのうち `basic-ftp` に深刻度 high の勧告が出ていた。使う API は 7 つだけなので、fetch で直接呼ぶ |
| Tauri 公式の `tauri-driver` | mac に対応していない (WKWebView の WebDriver が無い) |
| `@crabnebula/tauri-driver` | mac では有料のキーが要る |
| `tauri-webdriver-automation` + `tauri-wd` | MIT/Apache-2.0 だが、利用が少ない (約 4 千ダウンロード) |
| MCP の橋渡し (`tauri-plugin-mcp-bridge` など) | 入れていない。窓の画像と JS の実行は WebDriver で足りる (`npm run desktop:inspect`)。もう 1 つ自動操作のサーバをアプリに入れることになり、npm の MCP サーバも第三者製のため |

## ビルド

アプリは音のエンジン (`src-tauri/audio-engine`) をリンクする。エンジンが使う sfizz は submodule
(`third_party/sfizz`) で、cargo のビルドの中で cmake にかけるので、`make desktop` / `make desktop-build` /
`make e2e-desktop` には submodule と cmake が要る (`git submodule update --init --recursive`、`brew install cmake`)。

`npm run tauri build` (または `npm run tauri dev`) の前に、`scripts/prepare-desktop.mjs` が自動で走る。

- `uv` のバイナリを取得して `src-tauri/binaries/` に置く (ハッシュが合わなければ中止する)
- `backend/` の `.py` と `pyproject.toml` / `uv.lock` を `src-tauri/runtime/` に並べ直す

どちらも生成物で、コミットしない。

署名は ad-hoc (`signingIdentity: "-"`) で、Apple Developer ID での署名と公証はしていない。
ad-hoc 署名は、同梱物を含めてバンドルの封印を整えるためのもの。配布するときに Developer ID で
署名・公証する場合は、`tauri.conf.json` の `signingIdentity` を差し替える
(`Entitlements.plist` のマイクの許可は、そのまま要る)。

## MIDI キーボードの入力

mac の WebView（WKWebView）は Web MIDI API を持たない（実測で確認）。そこでデスクトップ版では、
Rust が OS の MIDI を受けて画面に渡す（`src-tauri/src/midi.rs`）。

- 画面が `midi_start` を呼ぶと、つながっている入力ポートをすべて開く。受けたメッセージは
  イベント `midi-message` で画面に送る（中身はバイト列 `[status, data1, data2]`）
- 画面側は、Web MIDI API（開発用に Chrome で開いたとき）から来たメッセージと同じ経路で処理する。入力元の選び分けは
  `web-ui/src/lib/midi-input.ts` の `pickMidiSource()`
- 機器の抜き差しは自動では追わない。画面の「再検出」で開き直す。画面側は、同じ入力元を開き直す
  （入力元を作り直すと、前の受け口が残って、鍵盤 1 回が 2 回届く。`useMidiInput.ts` の `connect`）
- mac では、最初の MIDI クライアントを、run loop を回し続ける専用のスレッドで作って、持ったままにする（`midi.rs` の `prime`）。
  CoreMIDI は、機器の増減の知らせを、プロセスで最初にクライアントを作ったスレッドの run loop で受け取る。入力を開くスレッドも
  ポートの名前を調べるスレッドも run loop を回さないので、最初のクライアントをそこで作ると、起動のあとにつないだ鍵盤が
  「再検出」でも見つからない（2026-11-19 に、仮想のポートと実機で確かめた。減ったほうは、直す前から分かっていた）。
  メインスレッドで作る形は、起動してすぐ `midi_ports` がメインスレッド以外で先にクライアントを作るので、効かない
- 同じ鍵盤が 2 つ以上のポートから同じメッセージを送ってきたら、画面には 1 回だけ渡す（`midi::DuplicateFilter`）。
  SINCO SMK25 は、鍵盤 1 回が USB の 2 ポートと Bluetooth の 3 か所から届き、そのまま渡すとノートが 3 個ずつ入った
  （2026-11-19 に実機で確認。Bluetooth のぶんは USB の 2〜19 ミリ秒あとに届く）。0.1 秒以内に **別のポート** から届いた
  同じバイト列を重なりとし、先に届いたほうを通す。同じポートから続けて届いた同じメッセージは、重なりにしない。
  記録には全部を残し、重なりの行には「（ほかのポートと同じ。1 回として扱う）」と付ける
- 鍵盤を押してから音が出るまでの遅れは、MIDI の側ではなく、音を出す側に在る。届いてから画面が処理するまでは
  1〜2 ミリ秒。WKWebView の Web Audio は、知らせる値で 15.5 ミリ秒（`baseLatency` 2.7 + `outputLatency` 12.8。
  `latencyHint` を変えても同じ。2026-11-19 に実機で測った）で、利用者の耳にも「少し遅れる」と聞こえた。
  デスクトップ版の鍵盤の試聴は、いまは Rust の engine で鳴らす（下の「音の再生」）
- `midi_ports` は、つながっている入力ポートの名前を、開かずに返す。入力を始めるまでは、弾いても何も届かない
  （アプリは、弾かれたことを知れない）。そこで画面は、開いたときに 1 回だけこれを見て、鍵盤がつながっているのに
  MIDI 入力を始めていなければ、「MIDI 入力を始める」のボタンの付いた知らせを出す（`web-ui/src/lib/useMidiInput.ts`）。
  一度でも MIDI 入力を始めたか、知らせを ✕ で閉じたあとは、出さない。
  MIDI を使えない環境では、空のリストを返す（知らせを出さないだけ）。起動してすぐ呼ばれるので、メインスレッドでは動かさない
  （`#[tauri::command(async)]`。OS の MIDI の用意に時間がかかっても、窓を止めない）
- 開いたポートと、届いたメッセージは、**ポートの名前つきで** 動きの記録に残す（札 `midi-in`）。画面に渡すのはバイト列だけなので、
  どのポートから来たか（同じ鍵盤が USB と Bluetooth の両方で送ってきていないか、など）は、この記録で確かめる。
  つまみやホイールのように続くメッセージは、同じポートの同じ種類を 0.5 秒に 1 つだけ残す（間引くのは記録だけ。
  鍵盤の操作と、ペダル・スイッチ（コントロールチェンジの 64〜69）は、すべて残す）
- 鍵盤が無くても、仮想の MIDI ポートを使ったテストで OS の MIDI を通して確かめられる
  （`cargo test -- --ignored 仮想ポート`）。本物の窓のテスト（`make e2e-desktop`）は、入力を開いたあとに仮想のポートを作り
  （`web-ui/e2e-desktop/virtual-midi.swift`）、「再検出」で見つかることと、鍵盤 1 回が 1 回だけ届くことを確かめる

受け取った音をどう録るか（ステップ入力・リアルタイム録音）は画面が決め、試聴の音は、画面が Rust の engine に
頼んで鳴らす（下の「音の再生」。MIDI 入力 → 画面 → `audio_live_note`）。

「弾く」画面（`web-ui/src/components/PlayView.tsx`）を開いているあいだだけは、MIDI 鍵盤を **Rust の中で engine へ直接つなぐ**
（`audio_live_thru`。2026-12-01）。画面との往復と、画面の描き直しの待ちを、鳴るまでの道から外すため。

- 画面が `audio_live_thru` に、鳴らす楽器・強さの効き方・ペダルの向きを渡す。Rust は楽器を先に読んでから受け付ける
  （素材が無ければ断る。MIDI のスレッドでは素材を読まない）。`null` を渡すと切り、押している音とペダルを離す
- つないでいるあいだ、`midi_start` の受け口（OS の MIDI スレッド）が、重なりの判定のあとに `AudioState::midi_thru` を呼ぶ。
  鳴らすのは鍵盤の操作とサステインペダル（CC64）だけ。画面への `midi-message` は、これまでどおり送る
- 画面は、MIDI 鍵盤の音を自分では鳴らさない（鍵盤を光らせる・録るのに使う）。パソコンのキーと画面の鍵盤の音は、
  これまでどおり `audio_live_note` で鳴らす
- 強さの効き方の式は、Rust（`audio.rs` の `VelocityCurve`）と画面（`lib/velocity-curve.ts`）の両方に在る。変えるときは両方を変える
- ふだんの MIDI 入力（ピアノロール）は、直接つながない（楽器はトラックで変わり、ドラムの合成音もあるので、画面が決める）。
  サステインペダルは、ふだんの MIDI 入力でも `audio_live_pedal` で音に効かせる（録るノートの長さには反映しない）

## 音の再生

デスクトップ版では、再生・停止・位置・区間ループ・メトロノーム・録音前のカウント・鍵盤の試聴を、
Rust の engine (`src-tauri/audio-engine`、crate `bunri-audio`) が cpal で鳴らす。画面とのつなぎは
`src-tauri/src/audio.rs` (command は `audio_` で始まるもの、event は `audio://position`)。
画面の側の口は `web-ui/src/lib/native-audio.ts` の 1 か所で、呼ぶのは再生エンジン (`lib/engine.ts`) だけ。
設計・決めたこと・音の決まりは [instrument-engine-design.md](instrument-engine-design.md)
(「再生を Rust に移して分かったこと」)。

変えるときは両側を一緒に変える:

- command の名前・引数 (`audio.rs` の `#[tauri::command]`) と、`native-audio.ts` の呼び出し。
  クリップの音声 (`audio_clip_put`) は、生のバイト列とヘッダで渡す (JSON にしない)
- 位置の event の中身 (`PositionEvent`)。画面は `token` が今の再生のものだけを使う
- 曲の中身 (`audio_set_song`) のクリップの鳴らす範囲とフェード (`audioStartSec` など。画面の `lib/clip.ts` と同じ決まり)、
  ドラムのトラックの高さと種類 (`drums`。画面の `lib/drums.ts` の `DRUM_ROWS`)、ドラムに向けた試聴 (`audio_live_note` の `drum`)。
  ドラムの音そのもの (`audio-engine/src/drum.rs`) は画面の `lib/drum-sound.ts` の写しなので、変えるときは両方を変え、
  `node scripts/webaudio-reference.mjs` で基準の WAV を作り直す (`tests/webaudio_parity.rs`)
- 音声スレッド (cpal のコールバック) の中では、メモリの確保と解放・ロック・ファイルの読み書き・ログ出力をしない
- Rust の呼び出しが失敗したら、画面はそのセッションのあいだ Web Audio に切り替える。Rust の側は、
  正しくない引数を黙って直さず、エラーで返す

書き出し (WAV)・録音 (`MediaRecorder`)・音声のデコードは、画面側のまま。

音の遅れ (出力のバッファの長さ) は、「弾く」画面の「音の遅れ: 短い / ふつう / 安定」で選ぶ (128 / 256 / 512 フレーム。既定は「ふつう」)。
画面は覚えた値を `audio_init` の `latency` で渡し、選び直したときは同じ command で開き直す (再生は一時停止する。
試聴の音量は開き直しても保つ)。デバイスがその長さを受け付けなければ、デバイスの既定の長さで開く。
2026-12-01 に、開発機の本物の窓で見積もり (`outputLatencySec`) を測ると、短い 約 5 ms・ふつう 約 8 ms・安定 約 13 ms だった。
鍵盤の試聴のサステインペダル (`audio_live_pedal`) と音量 (`audio_live_gain`。曲の音には掛けない) も、Rust の transport が持つ。

## 動きの記録

アプリの中でいま何が起きたかを、起きた順に 1 行ずつファイルに残す（`src-tauri/src/activity.rs`）。
利用者が画面の「記録」で見るもので、Claude Code などのエージェントも同じファイルを読む
（中身と使い方は [ui-testing.md](ui-testing.md)「4. 頼まれた操作を行い、動きの記録で追う」）。

- 置き場は、データ置き場の `logs/activity.log`（`LaunchConfig::data_dir()` と同じ決め方）。開発時はリポジトリ直下の `logs/`
  （`.gitignore` に入れてある）、配布物はアプリのデータ置き場の `data/logs/`、テスト用のビルドは一時ディレクトリの中。
  データの整理（`/api/storage`）は、この場所を数えも消しもしない
- 画面で起きたことは、画面がコマンド `activity_record`（`tag`・`message`・`echo`）で 1 行ずつ送る。
  ネイティブ側で起きたこと（MIDI の受信）と、`echo` を付けて外から足した行（エージェントの操作）は、
  イベント `activity` で画面にも渡す。`activity_info` は、ファイルの場所を返す
- 画面から来た文字列は、そのまま書かない。札は英小文字・数字・ハイフンだけにし、改行は空白にして必ず 1 行に収め、
  400 文字で切る（記録の行を偽れないように）
- 起動のときに 1 MB を超えていたら `activity.1.log` に回す（動いているあいだは 4 MB）。残すのは 1 世代だけ
- 書けなくても、アプリの動きは止めない（置き場を作れなければ、記録しないだけ）
- 何を載せて何を載せないかは、画面側が決めている（`web-ui/src/lib/activity.ts`）。入力欄に打っている途中の文字、API キー、
  sidecar のトークン、API に送った中身、API のクエリの値は載せない（プロジェクト・トラック・ファイルの名前は、
  結果の文やボタンの名前として載る）。**載せるものを増やすときは、秘密と、利用者が打った文が入らないことを確かめる**
- MIDI の受信は、OS の MIDI スレッドでは書かない。画面へメッセージを送ったあと、記録する文を別のスレッドへ渡すだけにする
  （ファイルへの書き込みや錠を待つと、そのぶん発音と録る位置が遅れるため）
- 回し替え（名前の付け替え）に失敗したときは、同じファイルを空にして続ける（伸ばし続けない）

## API キー

Claude の API キー（再現ガイドが使う）は配布物に同梱しない。利用者が設定画面で入れたキーを、
Rust が OS のキーチェーンに保存する（`src-tauri/src/secrets.rs`。サービス名はアプリの識別子）。

- 起動時、Rust がキーチェーンから読み、sidecar に環境変数 `ANTHROPIC_API_KEY` で渡す
  （すでに環境変数が在るときはそちらを使い、キーチェーンは読まない）
- 設定した直後は、画面が動いている sidecar にも API で渡す。sidecar はメモリにだけ持つ
- キーは画面にもログにも返さない。ファイルにも書かない
- 署名が ad-hoc の間は、アプリをビルドし直すたびに、キーチェーンが読み出しの許可を尋ねることがある
  （項目が、書き込んだときの署名に結び付いているため）

## 同梱していないもの

| もの | ライセンス | 無いとき |
|---|---|---|
| libfluidsynth (FluidSynth) | LGPL-2.1 | GM 音源の代わりに内蔵のシンセで鳴る |
| `MuseScore_General.sf3` (SoundFont) | MIT | 同上 |
| ffmpeg | LGPL / GPL (ビルドによる) | MP3 / MP4 の変換だけ使えない |

利用者が自分で入れれば使える (README の手順)。Finder から起動したアプリの `PATH` には
Homebrew の置き場が入っていないので、Rust 側で `/opt/homebrew/bin` などを `PATH` に足し、
`HOMEBREW_PREFIX` を渡している。

同梱しなかった理由: libfluidsynth は依存するライブラリ (glib など) ごと同梱して、LGPL の条件
(差し替えられる形での配布、ライセンス文の同梱) を満たす必要がある。SoundFont は MIT で同梱できるが、
libfluidsynth が無ければ使えない。まず「無くても動く」形で出し、同梱は需要を見て決める。

## 今回やっていないこと

- 録音と書き出しの Rust への移行。いまは `MediaRecorder` と Web Audio のまま（再生は Rust に移した。上の「音の再生」）
- sfizz と依存のライセンス文の同梱（配布する前に要る。[instrument-engine-design.md](instrument-engine-design.md) の「分かっていない点」）
- VST プラグインの GUI ホスト
- Windows / Linux 向けの配布物 (ブラウザで開く版と Docker を廃止したので、いまは mac でしか使えない)
- Apple Developer ID での署名・公証、自動更新
- 書き出し (WAV・MIDI) の保存先を選ぶダイアログ (プロジェクトの保存にはダイアログを入れた)。いまは `~/Downloads` に保存する (同じ名前が在れば `名前 (1).wav` のように番号を付ける)。
  保存は Rust が受けている (`src-tauri/src/windows.rs` の `on_download`)。受けなくても WKWebView は `~/Downloads` に
  保存するが、受けておくとログに残り、窓を自動操作するテストが保存先を差し替えられる

# 常州 AI Club Token 用量助手

在本机汇总 AI 编程工具记录的 Token 用量，支持 macOS Apple Silicon、Windows x64 和 Linux x86_64（AppImage）。开启统计来源后，可按日期、工具和模型查看近 90 天的记录。连接社区后可同步每日模型汇总。

[下载正式客户端](https://changzhouai.club/token-usage)

## 本地开发

需要 Node.js 24、Rust stable 和对应平台的 Tauri 构建工具。Windows 开发环境使用 MSVC 和 WebView2。Linux 需要 WebKitGTK 4.1、AppIndicator、OpenSSL 等开发包（Ubuntu 24.04）：

```sh
sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev patchelf libfuse2t64 libdbus-1-dev pkg-config xdg-utils
```

Linux 通过 Secret Service（GNOME Keyring/KWallet）保存登录凭证，运行 AppImage 需要 FUSE 2；没有 FUSE 的环境可用 `APPIMAGE_EXTRACT_AND_RUN=1 ./AI-Club-Token-Usage-Helper-*.AppImage` 直接解包运行。Tauri 是桌面版本，Electron 用于共享界面和采集逻辑的验证。

```sh
npm ci
npm ci --prefix desktop/token-usage-tauri
npm run check:sources
npm run test:native
npm run test:collector
npm test
npm run build
```

构建结果在 `desktop/token-usage-tauri/src-tauri/target/release/bundle/`（macOS 为 `macos/`，Windows 为 `nsis/`，Linux 为 `appimage/`）。本地构建生成不含应用内更新签名的测试安装包，正式下载和应用内更新由维护者通过发布流程签名。

## 参与维护

从 `main` 建分支，提交改动后发 Pull Request。GitHub Actions 会检查 macOS、Windows 和 Linux 的原生采集、共享代码和来源清单。测试安装包默认不构建：改动涉及 `desktop/token-usage-tauri/src-tauri/`（仅升版本号除外）时自动构建，其他 PR 由维护者加上 `build-package` 标签后构建。PR 的 Checks 显示运行进度，运行结束后会新增一条评论，记录各平台的检查结果和测试包链接。重新运行会留下新评论。PR 阶段不会上传 COS。

- 桌面宿主和原生采集位于 `desktop/token-usage-tauri`。
- 共享界面和 JavaScript 测试位于 `desktop/token-usage`。
- 命令行采集器位于 `public/tools`。
- 新增来源时编辑 `sources.json`，再运行 `node scripts/sync-token-usage-sources.mjs`。`upload` 表示社区榜单是否已支持该来源：新来源先标 `false`，数据只在本机统计；社区网站的来源白名单、校验规则和数据库迁移上线后再改为 `true`，客户端才会把它纳入上传快照。社区同步的白名单和数据库规则由服务端维护者配套更新。

合并由维护者负责，合并后自动发版，贡献者不需要任何发布凭证。PR 标题会进入更新说明，请按 `feat(范围): 说明` 的格式写清楚改了什么。

提交采集问题时，请使用去标识的最小样本，例如来源、版本、字段名和 Token 分项。真实会话、提示词、账号及凭证留在本机。

## 发布（维护者）

正式版本只从 `main` 发布，合并到 `main` 就是发版前唯一的一次审核：合并后「发布 Token 用量助手」自动运行，不需要再开升版 PR，也不需要在 Actions 里批准。

1. 合并 PR。流程按 `main` 的状态决定做什么：
   - 客户端版本号高于最新的 `v*` tag：发布这个版本。想自己定版本号时，在 PR 里带上 `npm run version:set -- 0.6.0` 的改动即可，它会同步 `desktop/token-usage-tauri` 的五份版本清单。
   - 版本号与 tag 相同，tag 之后有 `feat`、`fix` 或 `perf` 提交：流程向 `main` 提交一次升版并在同一次运行里发布。有 `feat` 升次版本（0.5.26 → 0.6.0），只有 `fix` 或 `perf` 升补丁位（0.5.26 → 0.5.27）。
   - 只有 `docs`、`ci`、`chore` 等提交：不发版。
2. 流程构建并签名各平台安装包，再由同一个 `publish` 任务取回这些签名工件，依次对所有平台执行 COS 上传校验、官网发布和应用内更新，前一阶段全部成功才进入下一阶段。最后打上 `v版本号` 的 tag 并创建 GitHub Release，附上各平台安装包，用于版本留档和备用下载；国内用户仍从官网和 COS 获取。运行结果会作为新评论回写到触发这次发版的 PR。
   - 更新说明由 tag 之后的 `feat`、`fix`、`perf` 提交标题生成，写进应用内更新清单，用户在更新提示里看到。同版本的清单发布后不能修改，写错只能发新版本，所以合并时把 squash 提交的标题改成给用户看的说法。
   - `publish` 失败时选「Re-run failed jobs」，它会复用已签名的工件，已完成的步骤自动跳过。不要选「Re-run all jobs」：重新构建的安装包字节不同，同版本会被拒绝。tag 是「已发布」的标记，失败的运行要在下一次合并前补完，否则下一次合并会重新构建并发布同一个版本而被拒绝；补不完就用 `npm run version:set` 换一个新版本号。
   - 正常耗时：三个平台构建各约 8–15 分钟，`publish` 任务在一分钟内完成。上传步骤超过几分钟属于异常，单次请求 5 分钟超时，最多自动重试 3 次。
   - 上传走 COS 全球加速域名，由环境 `desktop-release` 的变量 `TENCENT_COS_ACCELERATE=true` 开启；GitHub 的机器直连国内 COS 时每个文件可能要几分钟。更换存储桶时先在新桶上开启「全球加速」，否则上传会被拒绝。
3. 想攒几个改动一起发，把仓库变量 `AUTO_RELEASE` 设为 `false`，合并不再触发发版。之后在 Actions 手动运行「发布 Token 用量助手」并打开「立即发布」，或把变量改回去等下一次合并，累计的改动会一起发出。手动运行时可以自己填写更新说明。
4. 只想演练时先把 `AUTO_RELEASE` 设为 `false`，再手动运行并关闭「立即发布」，后台只保存草稿，不推应用内更新，也不打 tag。重新构建的安装包字节不同，同版本不会被覆盖：核对后在后台发布该草稿，再下载这次运行的 Artifacts，用其中的更新包对每个平台各执行一次 `npm run updater:publish -- --file <更新包> --version 0.5.20 --platform <macos|windows|linux> --notes-file notes.txt --apply`，最后推送 `v0.5.20` 的 tag；否则改用新版本号。这条命令需要 `.env.local` 里有 `TENCENT_COS_SECRET_ID`、`TENCENT_COS_SECRET_KEY`、`TENCENT_COS_BUCKET` 和 `TENCENT_COS_REGION`。

配置：

- 环境 `desktop-release` 的密钥 `RELEASE_BOT_TOKEN`：流程用它向受保护的 `main` 提交升版。使用仓库管理员名下、只授权本仓库、带 Contents 读写权限的 fine-grained PAT。它能绕过 `main` 的分支保护，所以放在只允许 `main` 使用的环境里，不要设成仓库密钥，否则有写权限的人在任意分支加一个工作流就能读到。未配置时，需要升版的运行会失败并提示手动合并升版提交。
- 签名密钥、对象存储和后台账号供环境 `desktop-release` 的任务使用，这个环境只允许 `main` 分支运行，不设审批人。

本地也可运行 `npm run version:set -- 0.5.20` 后执行 `npm run desktop:release -- --version 0.5.20 [--upload | --publish] --notes-file notes.txt`，凭证从 `.env.local` 读取。`--publish` 成功后会推送 `v0.5.20` 的 tag，告诉发布流程这个版本已经发过；本地只发布了当前系统的平台，其他平台不会再由流程补发。应用内更新地址和签名公钥写在 `tauri.conf.json`，更换会导致已安装的客户端无法自动更新。

Linux 只发布 AppImage，应用内更新也只在 AppImage 上生效；构建在 Ubuntu 24.04 上进行，要求用户系统 glibc ≥ 2.39。官网后台需要支持 `platform=linux` 的发布记录。

### 与社区网站的配合

- 新增统计来源：先在网站仓库更新来源白名单与数据库迁移并上线，再在本仓库把 `sources.json` 的 `upload` 改为 `true` 并发版。`upload: false` 的来源只在本机统计，上传快照会自动跳过，不会拖累已支持来源的同步。两边的 `sources.json` 应保持一致。
- 服务端支持列表：上传前客户端会请求公开接口 `GET /api/token-usage/capabilities`（返回 `{ clients, collectors, limits }`），实际上传的来源 = `sources.json` 中 `upload: true` 的来源 ∩ 服务端返回的 `clients`。接口 404（旧服务端）、超时（5 秒）或格式不对（`clients` 缺失、为空或含非字符串）时退回内置的 `UPLOAD_CLIENTS`。成功结果按站点缓存 6 小时，失败 10 分钟后再试；上传遇到 400 `unsupported_source` 时清掉缓存，下次同步重新拉取。三处实现保持一致：桌面版 Rust（`model.rs` / `store.rs`）、`desktop/token-usage/core.mjs` 与 `public/tools/club-usage.mjs`。
- 同步提示会区分两种情况：服务端暂不支持的来源逐个点名（「社区服务端暂不支持 X、Y，这些来源仅在本机统计。」）；本机目录尚未开放上传的来源仍提示「暂无社区榜单，仅在本机统计」。
- `public/tools/club-usage.mjs` 以本仓库为准，改动发版后同步一份到网站仓库的 `public/tools/`。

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
- 新增来源时编辑 `sources.json`，再运行 `node scripts/sync-token-usage-sources.mjs`。社区同步的白名单和数据库规则由服务端维护者配套更新，服务端上线后才发布客户端。

合并和发版由维护者负责，贡献者不需要任何发布凭证。

提交采集问题时，请使用去标识的最小样本，例如来源、版本、字段名和 Token 分项。真实会话、提示词、账号及凭证留在本机。

## 发布（维护者）

正式版本只从 `main` 发布，签名密钥、对象存储和后台账号保存在 GitHub 环境 `desktop-release`，运行前需要维护者批准。

1. 合并升版 PR。`main` 有新提交时，「准备升版 PR」会按上一个 `v*` tag 之后的提交标题推算版本号，并创建或更新分支 `chore/release-next` 上的升版 PR，正文列出这次的新功能和修复：有 `feat` 升次版本（0.5.26 → 0.6.0），只有 `fix` 或 `perf` 升补丁位（0.5.26 → 0.5.27），只有 `docs`、`ci`、`chore` 等提交时不开 PR。已合并的升版在发版前不会再被推高。
   - 这个流程用仓库密钥 `RELEASE_PR_TOKEN` 推分支和开 PR：一个只授权本仓库、带 Contents 和 Pull requests 读写权限的 fine-grained PAT。默认的 `GITHUB_TOKEN` 开出的 PR 不会触发必过检查。未配置时流程只给出警告。
   - 想用别的版本号，或没有配置密钥时，手动提交并合并：`npm run version:set -- 0.5.20`，它会同步 `desktop/token-usage-tauri` 的五份版本清单。
2. 在 Actions 运行「发布 Token 用量助手」，版本号与 `main` 一致，填写更新说明，打开「立即发布」。流程需要批准两次环境：第一次构建并签名各平台安装包，第二次由同一个 `publish` 任务取回这些签名工件，依次对所有平台执行 COS 上传校验、官网发布和应用内更新，前一阶段全部成功才进入下一阶段。最后会打上 `v版本号` 的 tag 并创建 GitHub Release，附上各平台安装包，用于版本留档和备用下载；国内用户仍从官网和 COS 获取。若发版提交来自已合并的 PR，每次运行的结果会作为新评论回写到 PR。
   - `publish` 失败时选「Re-run failed jobs」，它会复用已签名的工件，已完成的步骤自动跳过。不要选「Re-run all jobs」：重新构建的安装包字节不同，同版本会被拒绝。
   - 更新说明会写进应用内更新清单，用户在更新提示里看到。同版本的清单发布后不能修改，写错只能发新版本。
   - 正常耗时：三个平台构建各约 8–15 分钟，`publish` 任务在一分钟内完成。上传步骤超过几分钟属于异常，单次请求 5 分钟超时，最多自动重试 3 次。
   - 上传走 COS 全球加速域名，由环境 `desktop-release` 的变量 `TENCENT_COS_ACCELERATE=true` 开启；GitHub 的机器直连国内 COS 时每个文件可能要几分钟。更换存储桶时先在新桶上开启「全球加速」，否则上传会被拒绝。
3. 只想演练时关闭「立即发布」，后台只保存草稿，不推应用内更新。重新构建的安装包字节不同，同版本不会被覆盖：核对后在后台发布该草稿，再下载这次运行的 Artifacts，用其中的更新包对每个平台各执行一次 `npm run updater:publish -- --file <更新包> --version 0.5.20 --platform <macos|windows|linux> --notes-file notes.txt --apply`；否则改用新版本号。这条命令需要 `.env.local` 里有 `TENCENT_COS_SECRET_ID`、`TENCENT_COS_SECRET_KEY`、`TENCENT_COS_BUCKET` 和 `TENCENT_COS_REGION`。

本地也可运行 `npm run desktop:release -- --version 0.5.20 [--upload | --publish] --notes-file notes.txt`，凭证从 `.env.local` 读取。应用内更新地址和签名公钥写在 `tauri.conf.json`，更换会导致已安装的客户端无法自动更新。

Linux 只发布 AppImage，应用内更新也只在 AppImage 上生效；构建在 Ubuntu 24.04 上进行，要求用户系统 glibc ≥ 2.39。官网后台需要支持 `platform=linux` 的发布记录。

### 与社区网站的配合

- 新增统计来源：先在网站仓库更新来源白名单与数据库迁移并上线，再在本仓库改 `sources.json` 并发版。两边的 `sources.json` 应保持一致。
- `public/tools/club-usage.mjs` 以本仓库为准，改动发版后同步一份到网站仓库的 `public/tools/`。

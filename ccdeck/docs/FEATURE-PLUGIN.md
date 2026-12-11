# CCDeck 功能插件规范

版本 1.3 · 2026-12-10 · 适用 CCDeck 0.1.0 起

1.3：取消页面内同时循环的动画数量上限（8.4、12）：循环动画在视窗内即可播放，离开视窗时应当暂停。

1.2：设计规则同步 CCDeck 2.0 的 Q 弹动效风格（8.4、8.6、8.7）：进场、选中、状态变化统一使用弹簧曲线；页面内同时循环的动画上限改为 3 个；补充按钮松手回弹、列表入场、图标弹跳的配方。
1.1：功能列表中的插件图标改为 36×36（8.8）。

本文件是为 CCDeck 编写“功能插件”的唯一依据，面向编写插件的 agent。它自足：写插件不需要再读 CCDeck 的其他文档或源码。关键词“必须 / 禁止 / 应当 / 可以”按 RFC 2119 理解（MUST / MUST NOT / SHOULD / MAY）。

目录：

1. 概念与生命周期
2. 目录结构
3. 清单 `plugin.json`
4. 页面的加载方式
5. 运行环境
6. 桥接 API `window.ccdeck`
7. 底层消息协议
8. 设计规则
9. 移植现有网页工具
10. 开发与调试
11. 完整示例
12. 提交前检查清单

---

## 1. 概念与生命周期

- **功能**（界面上的名字，术语见 8.2）= 一个项目自带的工具页面。它放在项目目录里，随项目的代码一起维护和提交。
- CCDeck 的第一层是项目列表。进入项目后，顶栏有四个视图：**功能 · 会话 · 记忆 · 终端**（顶栏标签显示为“功能 / 对话 / 记忆 / 终端”）。“功能”视图列出该项目的全部功能插件，点击一个即打开它的页面。
- 扫描时机：进入项目时；用户在功能列表点“重新扫描”时。扫描只读每个插件的 `plugin.json` 并校验 `entry` 与 `icon` 指向的文件存在。插件页面里的文件改动无需重新扫描，点功能栏的“重新加载”即生效（不缓存，见 4.4）。
- 打开后，页面占据顶栏和功能栏以下的整个区域（见 5.2）。用户切到会话、记忆、终端时页面**保持加载**，运行中的程序继续运行、输出继续送达；切回时状态原样。
- 页面在以下情况被卸载：返回功能列表、点“重新加载”、离开项目、关闭窗口。卸载时，该页面通过 `ccdeck.exec` 启动且尚未退出的程序**连同其子进程**全部被终止。页面不会收到任何卸载通知，`beforeunload` / `unload` 不可依赖。需要跨卸载保存的状态必须随时写入文件（6.6）或 `localStorage`（5.4）。
- 同一时刻最多一个功能页面处于加载状态。
- 窗口在显示另一台设备的会话时（远程连接，见 5.6），功能不可用。

## 2. 目录结构

```
<项目根>/
└─ .ccdeck/
   └─ features/
      └─ <id>/                 一个插件一个目录；目录名就是 id
         ├─ plugin.json        必须
         ├─ index.html         入口页面（文件名可在清单中改）
         ├─ icon.svg           可选
         └─ …                  任意静态文件：js、css、图片、字体、wasm、数据
```

- `<id>` 必须匹配 `^[a-z0-9][a-z0-9-]{0,47}$`（小写字母、数字、连字符）。它在项目内唯一，用作 `localStorage` 命名空间（5.4），发布后不应再改。
- `.ccdeck/features/` 下不是目录的条目被忽略。是目录但没有可读清单的，在功能列表底部显示为错误行（“<id>：<原因>”），不影响其他插件。
- 插件目录内的所有文件都可被页面以相对 URL 访问；目录外的文件不能通过 URL 访问，只能经 `ccdeck.fs`（6.6）读取。
- 插件目录应当只放运行所需的构建产物。源码工程（`node_modules`、`src/` 等）放在项目其他位置，构建输出到插件目录。

## 3. 清单 `plugin.json`

UTF-8 编码的 JSON 对象，无注释，无尾随逗号。

| 字段 | 类型 | 必须 | 默认 | 规则 |
| --- | --- | --- | --- | --- |
| `name` | string | 是 | — | 去除首尾空白后非空。界面上的显示名，2–8 个汉字或等宽长度，名词或动宾短语，不加标点、不加“插件”“工具”字样 |
| `description` | string | 否 | `""` | 一行，不超过 24 个汉字，不加句号。列表副行显示 |
| `version` | string | 否 | `""` | 建议 semver，如 `1.2.0`。列表行尾显示 |
| `entry` | string | 否 | `"index.html"` | 插件目录内的相对路径，用 `/` 分隔；见下方路径规则；文件必须存在 |
| `icon` | string | 否 | 无 | 同 `entry` 的路径规则；文件必须存在。见 8.8 |

路径规则（`entry`、`icon`）：不能为空，不能以 `/` 开头，不能含 `.`、`..` 或空段（`a//b`），任何段不能含 `:`。`\` 视同 `/`。

未知字段被忽略，可以用来放插件自己的元数据，但应当加前缀（如 `"x-buildTargets"`）以免与将来的字段冲突。

扫描报错（原文，用于自查）：

| 情形 | 报错 |
| --- | --- |
| 清单不存在或不可读 | `读取 plugin.json 失败：…` |
| 不是合法 JSON | `plugin.json 不是有效的 JSON：…` |
| 缺 `name` 或为空 | `plugin.json 缺少 name` |
| `entry` 路径非法 / 文件不存在 | `entry 不是有效的相对路径：…` / `entry 指向的文件不存在：…` |
| `icon` 同上 | `icon 不是有效的相对路径：…` / `icon 指向的文件不存在：…` |

示例：

```json
{
  "name": "双端构建",
  "description": "构建 Windows 安装包与 Android APK",
  "version": "1.0.0",
  "entry": "index.html",
  "icon": "icon.svg"
}
```

## 4. 页面的加载方式

### 4.1 URL

插件目录由 CCDeck 自己的协议提供，每个插件目录在本次运行中有一个随机令牌 `<token>`：

| 平台 | 插件根 URL |
| --- | --- |
| Windows、Android | `http://ccdeck.localhost/<token>/` |
| macOS、Linux | `ccdeck://localhost/<token>/` |

入口页面的 URL 是 `插件根 URL + entry`。令牌每次启动都会变。

### 4.2 资源引用（必须遵守）

- 页面内引用自己的文件**必须**用相对 URL：`./app.js`、`assets/logo.png`、`../index.html`（在插件目录内）。
- **禁止**以 `/` 开头的绝对路径（`/app.js` 会解析到协议根，令牌丢失，返回 404）。打包工具必须配置相对基础路径：Vite `base: "./"`；webpack `output.publicPath: "auto"` 或 `"./"`；Create React App `"homepage": "."`。
- **禁止**硬编码 `http://ccdeck.localhost` 或令牌。需要绝对 URL 时用 `new URL("x.json", location.href)`。
- 不能用协议访问插件目录外的文件，也没有目录列表。缺失的文件返回 404。
- 路径区分大小写与否随操作系统，应当按实际大小写引用。
- 非 ASCII 文件名可以用，URL 中必须百分号编码（浏览器对相对 URL 会自动处理）。

### 4.3 MIME 类型

按扩展名（不区分大小写）：

| 扩展名 | Content-Type |
| --- | --- |
| html htm | `text/html; charset=utf-8` |
| js mjs | `text/javascript; charset=utf-8` |
| css | `text/css; charset=utf-8` |
| json map | `application/json`（json 带 `; charset=utf-8`） |
| svg | `image/svg+xml` |
| png jpg jpeg gif webp ico | 对应 `image/*` |
| woff woff2 ttf otf | 对应 `font/*` |
| wasm | `application/wasm` |
| txt md log | `text/plain; charset=utf-8` |
| csv | `text/csv; charset=utf-8` |
| xml | `application/xml` |
| mp3 wav mp4 pdf | 对应类型 |
| 其他 | `application/octet-stream` |

文本文件必须是 UTF-8。ES 模块（`<script type="module">`）可用，模块文件扩展名必须是 `.js` 或 `.mjs`。

### 4.4 其他服务规则

- 每个响应带 `Cache-Control: no-store`：改完文件后“重新加载”即可看到。
- 单个文件不超过 32 MiB，超出返回 413。更大的数据经 `ccdeck.fs` 读取或拆分。
- CCDeck 在每个 HTML 响应里注入两段 `<script>`：位置在第一个含 `charset` 的 `<meta>` 之后；没有则在 `<head>` 开始标签之后；都没有则在文档最前。因此：
  - 页面必须有 `<head>`，且应当以 `<meta charset="utf-8" />` 开头。
  - 页面自己的任何脚本（包括 `<head>` 里的内联脚本）执行时，`window.ccdeck` 已经存在，但在 `ccdeck.ready` 兑现前 `project`、`platform` 为 `null`（6.1）。
  - 插件目录内的每个 HTML 文件都会被注入，页面之间跳转（`<a href="settings.html">`）后桥接仍然可用。
  - 页面不得自行定义 `window.__CCDECK_TOKEN__`，也不得覆盖 `window.ccdeck`。

## 5. 运行环境

### 5.1 宿主

- 页面运行在 CCDeck 主窗口内的 `<iframe>`。引擎：Windows 为 WebView2（Chromium，常青版本）；macOS / iOS 为 WKWebView；Linux 为 WebKitGTK。目标平台为 Windows 时可以使用当前稳定版 Chromium 支持的全部特性；需要跨平台时以 Safari 17 为下限。
- iframe 的 `sandbox`：`allow-scripts allow-forms allow-modals allow-popups allow-downloads allow-same-origin`。即：脚本、表单、`alert/confirm/prompt`、弹出窗口、下载、同源存储可用；**不可**导航顶层窗口（`top.location` 赋值会失败）。
- 页面**无法**直接访问 Tauri（没有 `window.__TAURI__` / `__TAURI_INTERNALS__`），一切宿主能力经 `window.ccdeck`。
- 没有内容安全策略限制：页面可以 `fetch` 任意地址、加载远程脚本。但插件**应当**离线可用——依赖的库、字体打包进插件目录，不用 CDN。
- `alert / confirm / prompt` 可用但**禁止**使用（样式与应用不一致，且阻塞宿主窗口）。确认用页面内的原位确认（8.6）。
- 不要 `window.open` 网页；打开外部链接或文件用 `ccdeck.open`（6.7）。

### 5.2 尺寸与布局

- 页面区域 = 窗口宽度 × （窗口高度 − 顶栏高 − 功能栏高）。顶栏、功能栏各 44px（触屏 48px，窄窗口下顶栏不变）。窗口最小宽度可到 360px（手机竖屏），常见为 900–1600px。
- 功能栏由 CCDeck 绘制，已包含：返回（回到功能列表）、插件名、版本、重新加载。页面**不得**再画返回按钮、插件名大标题或重新加载按钮。
- 页面背景应当为 `--surface`（与功能栏衔接）。页面根元素应当 `height: 100%`，内部区域自己滚动；**禁止**让 `body` 横向滚动。
- 宽度不超过 640px 时为窄窗口，必须可用：多列改单列，左右留白减为 `--space-3`。
- 不依赖悬停：`(hover: none)` 设备上，悬停才出现的次要操作必须常显。

### 5.3 字体与主题

- 主题令牌由桥接在握手后写到 `document.documentElement` 的内联样式上（6.1、8.3）。CSS 中一律 `var(--token, 回退值)`；回退值只为了在 CCDeck 外直接打开文件时不至于完全无样式，可以省略。
- `document.documentElement.dataset.ccdeckScheme` 为 `"light"` 或 `"dark"`。系统切换深浅色时 CCDeck 会推送新值并重写令牌，页面无需刷新。页面也可以直接用 `@media (prefers-color-scheme: dark)`，两者一致。

### 5.4 存储

- `localStorage` / `sessionStorage` / IndexedDB 可用，持久保存在 CCDeck 的 WebView 数据目录。
- 所有插件（包括其他项目的插件）共用同一个源（`http://ccdeck.localhost` 或 `ccdeck://localhost`），存储互相可见。键**必须**加前缀 `<项目名>:<id>:`，例如 `gaia:fw-studio:lastPort`。
- 需要随项目提交、或跨设备共享的设置，写进项目里的文件（如 `.ccdeck/features/<id>/settings.json` 或项目自己的配置目录），用 `ccdeck.fs`。
- Cookie 不应使用。

### 5.5 信任模型

- 插件是项目的一部分，与项目代码同等可信。CCDeck **不限制**插件的能力：可以运行任意程序、读写任意路径、调用应用的任意命令。
- 因此插件**必须**：
  - 不在未经用户点击的情况下运行有副作用的程序（构建、部署、删除、写硬件、推送）。页面加载时只允许只读操作（读文件、`git status` 之类）。
  - 有破坏性或不可逆的操作（擦写固件、删除文件、发布）必须原位二次确认（8.6）。
  - 不把项目内容发往网络，除非这是该功能的明确用途且界面上写明。
  - 不调用 6.8 中标为“应用内部”的命令。

### 5.6 平台与远程

- 功能只在运行会话的本机可用。窗口连接到另一台设备时（显示的是那台设备的项目），CCDeck 不扫描、不打开功能。手机不运行会话，也就没有功能。
- 程序按 `ccdeck.platform` 选择（6.5）。只支持一个平台的插件必须在其他平台显示空状态（如“仅支持 Windows”），而不是让按钮点了报错。

## 6. 桥接 API `window.ccdeck`

TypeScript 声明（可直接复制到插件工程的 `ccdeck.d.ts`）：

```ts
interface CcdeckProject {
  /** 项目根目录的绝对路径，系统原生分隔符（Windows 为 `C:\\x\\y`）。 */
  cwd: string;
  /** 项目目录名。 */
  name: string;
}

type CcdeckPlatform = "windows" | "macos" | "linux" | "android" | "ios";

interface CcdeckTheme {
  scheme: "light" | "dark";
  /** 令牌名（不带 `--`）→ 计算值。见 8.3。 */
  vars: Record<string, string>;
}

interface CcdeckExecOptions {
  /** 可执行文件：绝对路径，或在 PATH 中查找的名字（`cmd.exe`、`git`、`python`）。 */
  program: string;
  args?: string[];
  /** 工作目录。相对路径相对项目根；省略为项目根。 */
  cwd?: string;
  /** 在 CCDeck 进程环境之上追加或覆盖的变量。 */
  env?: Record<string, string>;
}

interface CcdeckExecChunk {
  stream: "stdout" | "stderr";
  /** 一块输出。不按行切分：一行可能跨块，一块可能含多行。 */
  data: string;
}

interface CcdeckExecHandle {
  /** 本次运行的 id。 */
  id: string;
  /** 订阅输出；返回取消订阅函数。 */
  onData(fn: (chunk: CcdeckExecChunk) => void): () => void;
  /** 订阅退出，只触发一次；返回取消订阅函数。 */
  onExit(fn: (exit: { code: number | null }) => void): () => void;
  /** 终止程序及其全部子进程。程序已退出时无效果。 */
  kill(): Promise<void>;
}

interface CcdeckDirEntry {
  name: string;
  /** 绝对路径。 */
  path: string;
  dir: boolean;
  /** 字节数；目录为 0 或系统给出的值。 */
  size: number;
}

interface Ccdeck {
  /** 握手完成后兑现。之后 project、platform、theme 可用。 */
  readonly ready: Promise<void>;
  readonly project: CcdeckProject | null;
  readonly platform: CcdeckPlatform | null;
  readonly theme: CcdeckTheme;
  /** 调用应用命令（6.8）。参数键用 camelCase。 */
  invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  /** 运行程序，流式返回输出（6.5）。 */
  exec(opts: CcdeckExecOptions): CcdeckExecHandle;
  fs: {
    /** 读 UTF-8 文本（非法字节替换为 U+FFFD），上限 32 MiB。 */
    read(path: string): Promise<string>;
    /** 写 UTF-8 文本：覆盖已有文件，自动创建上级目录。 */
    write(path: string, content: string): Promise<void>;
    /** 列目录：目录在前，其后按名称排序。不递归。 */
    list(path: string): Promise<CcdeckDirEntry[]>;
  };
  /** 用系统默认程序打开文件、目录或网址。 */
  open(pathOrUrl: string): Promise<void>;
}

declare global {
  interface Window {
    ccdeck?: Ccdeck;
  }
}
export {};
```

### 6.1 就绪

- `window.ccdeck` 在页面任何脚本之前就存在；在 CCDeck 之外打开页面时它不存在（`undefined`）。插件应当判断并显示空状态（如“需在 CCDeck 中打开”）。
- `ready` 在宿主回复握手后兑现，通常在页面 `load` 前后数毫秒内。之前调用的 `invoke / exec / fs / open` 会排队，就绪后按调用顺序发出，因此可以不等 `ready` 直接调用；但读取 `project`、`platform` 前必须 `await ccdeck.ready`。
- `ready` 永不拒绝。宿主未响应时它保持挂起；插件不需要自己加超时。

### 6.2 路径

`fs.read / write / list`、`open` 的参数，以及 `exec` 的 `cwd`：

- 绝对路径原样使用：`C:\…`、`C:/…`、`\\server\share\…`、`/…`。
- 带协议名的网址原样使用：`https://…`、`mailto:…`、`file:///…`（协议名至少两个字符，以区别于盘符）。
- 其他一律视为相对项目根，拼接为 `<project.cwd>/<path>`。`..` 允许（完整能力）。
- Windows 上 `/` 与 `\` 都可用。返回值中的路径使用系统原生分隔符。

### 6.3 错误

- 所有返回 Promise 的方法失败时以 `Error` 拒绝，`message` 为中文的一句话原因（来自宿主，如 `无法读取 "C:\\x"：系统找不到指定的文件。 (os error 2)`）。
- 插件向用户显示错误时，必须改写为 8.2 的两段式（发生了什么；下一步怎么做），原始信息放在悬停提示或日志里。

### 6.4 主题

- `ccdeck.theme.vars` 已经写到根元素上；直接在 CSS 中用 `var(--name)`，脚本里一般不需要读它。
- 绘制 `<canvas>` 等不能用 CSS 变量的场合，从 `getComputedStyle(document.documentElement).getPropertyValue("--accent")` 读取，并在 `document.documentElement` 的 `data-ccdeck-scheme` 属性变化时重绘（`MutationObserver`）。

### 6.5 运行程序 `exec`

```js
const run = ccdeck.exec({ program: "git", args: ["status", "--short"] });
let out = "";
run.onData(({ data }) => (out += data));
run.onExit(({ code }) => { if (code === 0) render(out); else showError(out); });
```

语义：

- 立即返回句柄，同步注册 `onData / onExit` 不会丢失任何输出。
- 程序直接启动（`CreateProcess` / `posix_spawn`），**不经 shell**。重定向、管道、`&&`、通配符、内建命令（`dir`、`echo`、`cd`）、`.bat` / `.cmd` 文件都需要显式通过 shell：
  - Windows：`{ program: "cmd.exe", args: ["/d", "/c", "chcp 65001>nul & cmd /d /c .\\build.bat win"] }`（JS 字符串中的 `\\` 即一个反斜杠），或 `{ program: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", "…"] }`。
  - 项目内的脚本必须写成 `.\name.bat` 或绝对路径：CCDeck 的环境里可能设有 `NoDefaultCurrentDirectoryInExePath`，此时 `cmd` 不在当前目录中查找命令，裸写 `build.bat` 会报“不是内部或外部命令”。
  - macOS / Linux：`{ program: "/bin/sh", args: ["-c", "…"] }`。
  - Windows 上 `npm`、`npx`、`yarn` 是 `.cmd` 文件，必须经 `cmd.exe /d /c` 运行；`node`、`git`、`python`、`cargo` 是 `.exe`，可以直接运行。
- 标准输入为空设备：程序读输入立即得到 EOF。交互式程序（要求按键、输密码、`pause`）不能用；需要交互的用 CCDeck 的终端视图（让用户自己运行）。
- Windows 上程序不显示控制台窗口。
- 环境变量：继承 CCDeck 进程的环境，再叠加 `env`。CCDeck 若由开机自启或快捷方式启动，`PATH` 是登录时的值，之后安装的工具可能不在其中；插件应当在找不到程序时（`exec` 立即以 `code: -1` 退出，`stderr` 中有 `无法运行 <program>：…`）提示“未找到 <program>。安装后重启 CCDeck”。
- **编码**：输出按 UTF-8 解码，非法字节替换为 U+FFFD。中文 Windows 上 `cmd`、多数控制台程序按系统代码页（GBK/CP936）输出，会成乱码。必须：`cmd.exe` 的命令写成 `chcp 65001>nul & cmd /d /c <命令>`——`cmd` 自身一直使用它启动时的代码页，`/c` 命令行里的中文（如 `echo 中文`）在同一个 `cmd` 里切换代码页后仍是乱码；切换之后启动的内层 `cmd` 及其子程序才输出 UTF-8（已在 CCDeck 中实测）；PowerShell 以 `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ` 开头；Python 设 `env: { PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" }`；Java 加 `-Dfile.encoding=UTF-8 -Dstdout.encoding=UTF-8`。
- 块内的多字节字符可能被块边界截断（同一字符的字节分在两块里时，两块各出现一个 U+FFFD）。这在 8 KiB 的块边界上才会发生，展示日志可以忽略；需要精确解析时让程序把结果写进文件，退出后用 `fs.read` 读。
- 输出没有行缓冲保证：子程序自己可能整块缓冲到退出才输出（Python 设 `PYTHONUNBUFFERED=1`）。
- 退出码：正常退出为程序的退出码；被 `kill()` 终止时 Windows 为 `1`，Unix 为 `null`（被信号终止）；启动失败为 `-1`。插件要区分“用户停止”与“失败”时，自己记录是否调用过 `kill()`。
- `kill()`：Windows 上以 `taskkill /T /F` 终止整个进程树。其他平台只终止直接启动的进程（SIGKILL），它启动的子进程不受影响；在这些平台上，需要可停止的长任务应当用 `/bin/sh -c 'exec <程序> …'` 启动，使 shell 被程序本身替换。
- 并发不限，但同一按钮触发的程序在运行时必须禁用该按钮（8.6）。
- 程序在页面卸载时被终止（第 1 节）。需要在页面关闭后继续运行的后台服务，插件应当让程序自己脱离（例如 Windows `cmd /c start "" /b …`），并在下次加载时通过端口或 PID 文件找回它；这类服务必须在界面上提供停止操作。

### 6.6 文件 `fs`

- `read`：返回整个文件的文本。二进制文件不要用它读（会被替换字符破坏）；二进制资源放在插件目录内用 `fetch("./file.bin")` 读取。
- `write`：整体覆盖写，非原子（中途中断会留下不完整的文件）。项目的关键文件（工程配置、固件参数）应当先 `write` 到 `<name>.tmp`，再用 `exec` 运行 `cmd.exe /d /c move /y "<tmp>" "<name>"`（Unix：`mv`）替换；或由项目自己的脚本写入。
- `list`：只列一层。`size` 对目录无意义。不含 `.` 和 `..`。隐藏文件包含在内。
- 没有删除、重命名、监视 API。需要时用 `exec`（Windows：`cmd.exe /d /c del /q "x"`；Unix：`rm`）。
- 路径不存在时 `read / list` 拒绝；`write` 会创建上级目录。

### 6.7 打开 `open`

`ccdeck.open(path)` 用系统默认程序打开文件、目录（在文件管理器中打开）或网址（在默认浏览器中打开）。参数按 6.2 解析。

### 6.8 应用命令 `invoke`

`ccdeck.invoke(cmd, args)` 调用 CCDeck 主窗口能调用的任意命令，返回值即命令的返回值。参数键 camelCase。

插件可以使用的命令（稳定，桥接的 `fs / exec / open` 就是它们的封装）：

| 命令 | 参数 | 返回 |
| --- | --- | --- |
| `feature_read_text` | `{ path }`（绝对路径） | `string` |
| `feature_write_text` | `{ path, content }` | `null` |
| `feature_list_dir` | `{ path }` | `CcdeckDirEntry[]` |
| `feature_open_path` | `{ path }`（绝对路径或网址） | `null` |
| `feature_exec_kill` | `{ execId }` | `null` |
| `feature_scan` | `{ project }`（项目根绝对路径） | `{ features: FeatureInfo[], errors: string[] }` |
| `list_sessions` | 无 | 本机全部 Claude Code 会话 `{ sessionId, cwd, title, modifiedMs }[]`；按 `cwd` 过滤得到本项目的 |
| `memory_list` | `{ cwd, sessionId }`（`sessionId` 可为 `""`） | 项目的记忆与指令文件 `{ id, scope, fileName, exists, name, description, kind, modifiedMs }[]`，`scope` 为 `"project"`、`"user"` 或 `"auto"` |
| `memory_read` | `{ cwd, sessionId, id }`（`id` 取自 `memory_list`） | `string`；文件不存在时为 `""` |

直接 `invoke("feature_exec", …)` 不会把输出转给页面，必须用 `ccdeck.exec`。

应用内部命令（**禁止**调用，参数与行为随版本变化，误用会破坏用户的会话或连接）：`claude_*`、`pty_*`、`live_*`、`session_delete`、`transcript_tail`、`memory_write`、`memory_delete`、`remote_*`、`micu_*`、`window_material`。

## 7. 底层消息协议

只有不使用桥接脚本（例如页面运行在插件目录外加载的子框架里）时才需要。正常插件直接用 `window.ccdeck`。

- 页面 → 宿主：`window.parent.postMessage({ __ccdeck: 1, token, type, … }, "*")`。`token` 为 `window.__CCDECK_TOKEN__`。宿主只接受来源窗口是该 iframe、且 `token` 与该插件一致的消息。
- 宿主 → 页面：`{ __ccdeck: 1, type, … }`，来源为 `window.parent`。

| 方向 | type | 字段 |
| --- | --- | --- |
| 页面→宿主 | `hello` | — |
| 宿主→页面 | `hello` | `project: {cwd,name}`、`platform`、`theme: {scheme,vars}` |
| 宿主→页面 | `theme` | `theme` |
| 页面→宿主 | `invoke` | `id: number`、`cmd`、`args` |
| 页面→宿主 | `exec` | `id`、`execId: string`（页面生成，唯一）、`program`、`args`、`cwd`、`env` |
| 宿主→页面 | `result` | `id`、`ok: boolean`、`value` 或 `error: string` |
| 宿主→页面 | `exec` | `execId`、`stream`、`data` |
| 宿主→页面 | `exec` | `execId`、`exit: true`、`code` |

宿主在 iframe 每次 `load` 时也会主动发送 `hello`；页面收到多次 `hello` 时以最后一次为准。

## 8. 设计规则

插件页面在 CCDeck 窗口内显示，必须看起来是 CCDeck 的一部分。以下规则摘自 CCDeck 界面设计规范，对插件页面同样强制。

### 8.1 原则

| 原则 | 含义 | 检验 |
| --- | --- | --- |
| 清晰 | 每屏只有一个视觉重点；文字精练，书面语 | 遮住任意一段文字，界面仍能理解则删掉它 |
| 质感 | 层级靠材质、光影和间距，不靠边框和色块 | 去掉所有 1px 实线边框后层级仍然分明 |
| 灵动 | 动效传递状态和因果，进场、选择与结果带统一的 Q 弹手感，不做装饰，不拖慢操作 | 关闭全部动效后功能完整；开启后没有任何一步需要等待；同一类动作用同一条曲线 |

冲突时：清晰 > 不卡手 > 质感 > 动效丰富。

### 8.2 文案

规则：

1. 中文界面，书面语。禁用语气词（啦、哦、吧、呢、哈）、感叹号、拟人化（“正在努力…”“稍等一下哦”）。
2. 按钮和菜单项用动词或动宾短语，不超过 4 个汉字（专有名词如 `Windows`、`Android` 除外）。
3. 状态用名词或“动词+中”，不带省略号。进行中的含义由动态图标表达（8.7）。
4. 错误两段式：发生了什么；下一步怎么做。不道歉，不写“出错了”。例：“未找到 cargo。安装 Rust 后重启 CCDeck”。
5. 同一概念只用一个词，见下表。
6. 占位符只写可输入的内容，不写操作说明。快捷键放在悬停提示（`title`）里。
7. 标签、按钮、列表项末尾不加句号。数字与单位之间不加空格（`25.6k`、`6%`、`3.2s`）；中英文之间不加空格。
8. 一个界面元素最多一行说明文字。需要两行才能说清的，改交互而不是加文字。

术语：

| 用 | 不用 |
| --- | --- |
| 功能 | 插件、扩展、应用（界面上；文档中可称“功能插件”） |
| 项目 | 项目文件夹、工作目录、工作区 |
| 会话 | 对话、聊天 |
| 终端 | 命令行、控制台 |
| 运行 / 停止 | 执行、启动、中断、取消（指程序时） |
| 构建 | 编译打包、build |
| 设备 | 主机、客户端、节点（指机器时） |
| 本机 | 本地、这台电脑 |
| 允许 / 拒绝 | 确认、同意、批准、否决 |
| 断开 / 恢复 | 掉线、崩溃、重连 |
| 打开 | 浏览、查看（指用系统程序打开时） |

### 8.3 令牌

所有颜色、字号、间距、圆角、时长**必须**用 `var(--token)`，组件样式中不出现字面量（`0`、`100%`、`1px` 发丝线、`transform` 中的比例和角度除外）。桥接写到根元素上的令牌：

颜色（浅色 / 深色）：

| 令牌 | 用途 | 浅色 | 深色 |
| --- | --- | --- | --- |
| `--bg` | 窗口底色（最底层） | `#f5f5f7` | `#161618` |
| `--surface` | 内容面、页面背景 | `#ffffff` | `#1f1f22` |
| `--surface-raised` | 浮层、菜单 | `#ffffff` | `#2a2a2e` |
| `--material` | 半透明材质底（配 `--blur`） | `rgb(246 246 248 / 0.72)` | `rgb(30 30 33 / 0.72)` |
| `--label` | 主文字 | `#1d1d1f` | `#f5f5f7` |
| `--label-2` | 次要文字 | `#5c5c66` | `#a9a9b2` |
| `--label-3` | 占位、禁用、非必要信息 | `#8e8e96` | `#6e6e78` |
| `--separator` | 分隔线 | `rgb(60 60 67 / 0.14)` | `rgb(255 255 255 / 0.10)` |
| `--fill` | 控件底、悬停 | `rgb(120 120 128 / 0.12)` | `rgb(120 120 128 / 0.24)` |
| `--fill-2` | 更弱的底：代码块、卡片、输入框 | `rgb(120 120 128 / 0.07)` | `rgb(120 120 128 / 0.14)` |
| `--accent` | 主操作、选中、焦点环 | `#c2521c` | `#ff8a4c` |
| `--on-accent` | 强调色上的文字 | `#ffffff` | `#1c1c1e` |
| `--ok` | 成功、运行中 | `#1f9d55` | `#3ccf7e` |
| `--warn` | 警告 | `#b7791f` | `#f0b429` |
| `--danger` | 错误、破坏性操作 | `#d1342f` | `#ff6961` |
| `--terminal-bg` / `--terminal-fg` | 终端与程序输出区，两种主题相同 | `#161618` / `#e8e8ed` | 同左 |

- 强调色只用于主操作、选中态、焦点环，单屏面积不超过 5%。一屏最多一个强调色按钮。
- 语义色（ok / warn / danger）只表达状态，且必须同时有形状或图标区分，不能只靠颜色。
- 正文对比度不低于 4.5:1。`--label-3` 只用于非必要信息。
- 深色模式不靠阴影分层，浮层更亮即可。

字体（`font` 简写，直接 `font: var(--text-body)`）：

| 令牌 | 默认 | 触屏 | 用途 |
| --- | --- | --- | --- |
| `--text-caption` | 500 11/14 | 500 12/16 | 分组标题、徽标、行尾元信息 |
| `--text-footnote` | 400 12/16 | 400 13/18 | 副行、注释、状态 |
| `--text-body` | 400 13/18 | 400 15/20 | 界面正文、按钮、列表 |
| `--text-content` | 400 14/22 | 400 16/24 | 长文阅读 |
| `--text-headline` | 600 13/18 | 600 15/20 | 卡片标题、行内强调 |
| `--text-title` | 600 15/20 | 600 17/22 | 区块标题 |
| `--text-large` | 600 20/26 | 同左 | 空状态标题、大数字 |
| `--text-mono` | 400 12/18 等宽 | 400 13/20 | 日志、路径、命令、代码 |
| `--text-editor` | 400 13/20 等宽 | 400 14/22 | 可编辑的代码文本 |

另有 `--font-ui`、`--font-mono`、`--weight-medium`（500）、`--weight-strong`（600）、`--tracking-title`（-0.01em，用于 title / large）、`--tracking-caption`（0.02em）。

- 一屏最多三种字号。数字列用 `font-variant-numeric: tabular-nums`。
- 不用斜体、下划线（链接除外）、全大写。

间距与尺寸（4px 网格）：

| 令牌 | 值 | 令牌 | 默认 / 触屏 |
| --- | --- | --- | --- |
| `--space-half` | 2px | `--control-h` | 28 / 36px：按钮、输入框、菜单 |
| `--space-1` | 4px | `--control-h-compact` | 24 / 32px |
| `--space-2` | 8px | `--row-h` | 28 / 44px：单行列表行 |
| `--space-3` | 12px | `--row-h-double` | 40 / 56px：双行列表行 |
| `--space-4` | 16px | `--card-row-h` | 32 / 40px：卡片标题行 |
| `--space-5` | 24px | `--toolbar-row-h` | 44 / 48px |
| `--space-6` | 32px | `--icon` | 16 / 18px |
|  |  | `--icon-large` | 32px：空状态图标、列表图标 |
|  |  | `--content-w` | 720px：阅读内容最大宽度 |
|  |  | `--hairline` | 1px |
|  |  | `--stroke` | 1.5px：图标描边 |

圆角：`--radius-s` 6px（按钮、行、输入框）、`--radius-m` 10px（卡片、代码块、输出区）、`--radius-l` 14px（浮层、对话框）、`--radius-full`（圆点、胶囊、圆形按钮）。嵌套时内层圆角 = 外层圆角 − 内边距，不小于 `--radius-s`。

层级：

| 层 | 内容 | 做法 |
| --- | --- | --- |
| 0 | 页面背景 | `--surface`（大面积列表区也可用 `--bg`） |
| 1 | 卡片、分组 | `--fill-2` 底，`--radius-m`，无边框 |
| 2 | 悬浮于内容上的条 | `--material` + `backdrop-filter: var(--blur)` |
| 3 | 浮层、菜单、确认 | `--surface-raised` + `--radius-l` + `box-shadow: var(--shadow-pop)` |

- **禁止**新增 1px 实线边框作分组。唯一允许的线是 `--hairline` 粗的 `--separator` 发丝线，用于滚动内容上方的条底、页脚分隔。
- `--shadow-card` 只用于浮在 `--bg` 上的 `--surface` 卡片；`--shadow-pop` 只用于第 3 层。

### 8.4 动效

插件页与 CCDeck 使用同一套 Q 弹语言：所有出现、选择与状态变化都带一点弹性，不做炫技，不让人等待。三种手感：

- **弹入**：元素出现时略小、略低，落到位置时轻微过冲后停稳。
- **滑动**：选中指示、面板从一处滑到另一处，路径连续，不瞬移。
- **回弹**：按钮按下即时收缩，松手弹回；可点击元素悬停轻微抬起。

同一页面里同一种动作用同一条曲线，同一类进场用同一种幅度；不同页面的插件放在一起看，手感应当一致。

令牌（握手后写到根元素，见 8.3；直接用 `var(--name)`）：

| 令牌 | 值 | 用途 |
| --- | --- | --- |
| `--dur-1` | 90ms | 按下、悬停变色 |
| `--dur-2` | 160ms | 淡入淡出、小元素、所有退场 |
| `--dur-3` | 240ms | 展开折叠、内容淡入、列表增删 |
| `--dur-4` | 360ms | 视图切换的淡入 |
| `--ease-out` | `cubic-bezier(0.22, 1, 0.36, 1)` | 进场、响应操作 |
| `--ease-in` | `cubic-bezier(0.4, 0, 1, 1)` | 退场 |
| `--ease-move` | `cubic-bezier(0.65, 0, 0.35, 1)` | 屏内位移 |
| `--spring-soft` / `--spring-soft-dur` | 响应 0.36s、阻尼 0.9，520ms | 日常运动：悬停抬起、松手回弹、页面与列表入场、开关 |
| `--spring-pop` / `--spring-pop-dur` | 响应 0.34s、阻尼 0.6，640ms | 到达与选择：浮层、选中块、图标弹跳、空状态 |
| `--spring` / `--spring-dur` | 响应 0.30s、阻尼 1.0，450ms | 无过冲的默认弹簧，需要克制的位置 |
| `--spring-bounce` / `--spring-bounce-dur` | 响应 0.40s、阻尼 0.8，650ms | 仅用于需要引起注意的到达 |
| `--loop-bars` 1s · `--loop-breathe` 1.6s · `--loop-spin` 0.8s · `--loop-converge` 1.2s · `--loop-blink` 1s | | 动态图标循环周期 |
| `--stagger` | 20ms | 列表交错，最多 6 项 |

`--spring-pop` 的过冲约为 9%，是 Q 弹感的主要来源；其余曲线过冲不超过 1%。

规则：

1. 输入即响应：按下态在下一帧出现，用 `--dur-1`，不等弹簧；松手后才回弹。
2. 动效不阻塞操作：逻辑立即执行，动画期间元素可点击、可输入。
3. 可打断：状态变化用 `transition`，不用必须播完的关键帧。
4. 退场比进场快：退场一律 `--dur-2` + `--ease-in`，退场不做弹性。
5. 高频操作不加逐项动效：打字、滚动、日志追加、行悬停只变底色（`--dur-1`）。
6. 优先动 `transform` 和 `opacity`。高度变化用 `grid-template-rows: 0fr → 1fr`。允许的例外：`--dur-1` 的底色与文字色；图标内的 `stroke-dashoffset`；小型指示块（自绘标签、分段控件滑块）的位置与尺寸；不超过 2px 的悬停位移。不要对大面积布局的 `width`、`height`、`top`、`left` 做过渡。
7. 列表首屏每项交错 `--stagger`，最多 6 项，总延迟不超过 120ms；历史回放和滚动后新增的长列表不再做进场。
8. 预算：单次交互触发的动画总时长不超过 640ms；保持 60fps；循环动画不限数量，但只动 `transform` 与 `opacity`；离开视窗的循环动画应当暂停（`animation-play-state: paused`）。
9. 空间一致：浮层从触发点展开并收回触发点。
10. 弹性克制：过冲最多一次，幅度不超过 10%；同一元素不连续弹跳。

场景：

| 场景 | 动效 | 时长 / 曲线 |
| --- | --- | --- |
| 页面进入 | 上移 8px + 缩放 0.992 + 淡入 | `--spring-soft-dur` / `--spring-soft` |
| 按钮悬停 | 上移 1px，叠加层加深 | `--dur-1` / `--ease-out` |
| 按钮按下 | 缩放 0.96，即时 | `--dur-1` / `--ease-out` |
| 按钮松手 | 弹回原状 | `--spring-soft-dur` / `--spring-soft` |
| 列表行进场 | 上移 8px + 缩放 0.98 + 淡入，前 6 项交错 | `--spring-soft-dur` / `--spring-soft` |
| 列表行悬停 | 底色 `--dur-1`；行首图标放大到 1.06 | `--spring-pop-dur` / `--spring-pop` |
| 自绘标签 / 分段控件选中 | 选中块滑动，位置与宽度一起过渡 | `--spring-pop-dur` / `--spring-pop` |
| 浮层、菜单 | 自触发点缩放 0.94→1 + 淡入 | `--spring-pop-dur` / `--spring-pop` |
| 空状态 | 图标先弹入，文字随后上浮 | `--spring-pop-dur` / `--spring-soft-dur` |
| 展开折叠 | 高度 + 内容淡入，箭头旋转 90° | `--dur-3` / `--ease-out` |
| 复制 / 保存成功 | 图标变对勾，1.2s 后复原 | `--dur-2` / `--spring-pop` |
| 错误 | 图标水平抖动一次（±3px） | `--dur-3` |
| 新内容出现 | 上移 8px + 缩放 0.99 + 淡入 | `--spring-soft-dur` / `--spring-soft` |

减弱动效（必须实现）：

```css
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation: none !important;
    transition-property: opacity, background-color, color !important;
    transition-duration: var(--dur-2) !important;
    transition-timing-function: var(--ease-out) !important;
  }
}
```

循环动画停在静态帧，一次性动画直接呈现终态，悬停抬起与图标弹跳只保留颜色变化；信息不得缺失（静态帧本身必须能表达状态）。

### 8.5 布局

- 页面内边距：`var(--space-4) var(--space-5) var(--space-5)`；窄窗口 `var(--space-3)`。
- 区块之间 `--space-3` 到 `--space-5`，同一区块内 `--space-2`。
- 阅读型内容（说明、报告）最大宽度 `--content-w` 并居中；工具型内容（表格、日志、画布）铺满。
- 操作条：一行，左侧主操作（最多一个强调色按钮）+ 次操作，右侧状态与辅助操作。不超过一行，窄窗口自动换行。
- 主区域（日志、表格、画布）占据剩余高度并自己滚动。
- 区块标题用 `--text-title`。不要页面级大标题（功能栏已有插件名）。

### 8.6 组件配方

按钮（复制即用；`<button>` 已重置为无边框无背景、`font: inherit`）：

```css
.btn {
  position: relative;
  display: inline-flex; align-items: center; justify-content: center;
  gap: var(--space-1);
  height: var(--control-h);
  padding: 0 var(--space-3);
  border-radius: var(--radius-s);
  background: var(--fill);
  font-weight: var(--weight-medium);
  white-space: nowrap;
  cursor: pointer;
  /* The press lands at once; only the release rides the spring (8.4). */
  transition:
    transform var(--spring-soft-dur) var(--spring-soft),
    opacity var(--dur-1) var(--ease-out);
}
.btn::after {               /* 悬停、按下只改叠加层透明度 */
  position: absolute; inset: 0;
  border-radius: inherit;
  background: var(--fill);
  content: ""; opacity: 0; pointer-events: none;
  transition: opacity var(--dur-1) var(--ease-out);
}
.btn:hover:not(:disabled) { transform: translateY(-1px); }
.btn:hover:not(:disabled)::after { opacity: 0.6; }
.btn:active:not(:disabled) {
  transform: scale(0.96);
  transition-duration: var(--dur-1);
  transition-timing-function: var(--ease-out);
}
.btn:active:not(:disabled)::after { opacity: 1; }
.btn:disabled { opacity: 0.4; cursor: default; }
.btn.accent { background: var(--accent); color: var(--on-accent); }   /* 主操作，一屏一个 */
.btn.ghost { padding: 0 var(--space-2); background: none; font-weight: inherit; }
.btn.danger { color: var(--danger); }                                  /* 仅用于确认后的破坏性操作 */
.icon-btn { /* 同 .btn，另加：*/ width: var(--control-h); padding: 0; background: none; color: var(--label-2); }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
```

列表与页面进场（首屏才做，最多 6 项交错）：

```css
.page { animation: page-in var(--spring-soft-dur) var(--spring-soft) both; }
.list > * { animation: row-in var(--spring-soft-dur) var(--spring-soft) both; }
.list > :nth-child(2) { animation-delay: var(--stagger); }
.list > :nth-child(3) { animation-delay: calc(var(--stagger) * 2); }
.list > :nth-child(4) { animation-delay: calc(var(--stagger) * 3); }
.list > :nth-child(5) { animation-delay: calc(var(--stagger) * 4); }
.list > :nth-child(6) { animation-delay: calc(var(--stagger) * 5); }
@keyframes page-in { from { opacity: 0; transform: translateY(var(--space-2)) scale(0.992); } }
@keyframes row-in { from { opacity: 0; transform: translateY(var(--space-2)) scale(0.98); } }
```

自绘标签或分段选择的选中块必须滑动，不瞬移：

```css
.tabs { position: relative; }
.tab-thumb {
  position: absolute; top: 0; left: 0;
  width: var(--tab-w); height: var(--control-h);
  border-radius: var(--radius-s);
  background: var(--surface-raised);
  box-shadow: var(--shadow-card);
  transform: translateX(var(--tab-x));
  pointer-events: none;
  transition:
    transform var(--spring-pop-dur) var(--spring-pop),
    width var(--spring-pop-dur) var(--spring-pop);
}
```

`--tab-x`、`--tab-w` 由页面脚本测量当前选中项后写到标签容器上；只是在几个固定选项之间切换、且宽度相同的场合，也可以用 `translateX(calc(var(--index) * 100%))` 的滑块。

空状态：图标先弹入，文字随后上浮。

```css
.empty { animation: rise-in var(--spring-soft-dur) var(--spring-soft) both; }
.empty .icon-large { animation: pop-in var(--spring-pop-dur) var(--spring-pop) both; }
@keyframes pop-in { from { opacity: 0; transform: scale(0.82); } }
@keyframes rise-in { from { opacity: 0; transform: translateY(var(--space-2)); } }
```

- 图标按钮必须有 `aria-label` 和 `title`。
- 运行中的操作：触发它的按钮禁用；“停止”出现在其原位或紧邻处。
- **原位二次确认**：破坏性操作第一次点击后，按钮原位变为确认态（图标换成 `--danger` 的对勾，或文字变为“确认删除”这类），指针移开或失焦即取消，第二次点击才执行。不用 `confirm()`，不弹对话框。

列表行：

```css
.row { display: flex; align-items: center; gap: var(--space-2);
  min-height: var(--row-h); padding: 0 var(--space-2);
  border-radius: var(--radius-s); transition: background-color var(--dur-1) var(--ease-out); }
.row:hover, .row[aria-selected="true"] { background: var(--fill); }   /* 选中不用色条 */
.row-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.row-sub { color: var(--label-2); font: var(--text-footnote); }
.row-meta { color: var(--label-3); font: var(--text-caption); font-variant-numeric: tabular-nums; }
```

分组标题：`font: var(--text-caption)`，`color: var(--label-2)`，`letter-spacing: var(--tracking-caption)`，高 `--row-h`。

卡片：`background: var(--fill-2); border-radius: var(--radius-m); padding: var(--space-3)`，无边框。卡片标题行高 `--card-row-h`，`--text-headline`。

输入框：高 `--control-h`，`padding: 0 var(--space-2)`，`border-radius: var(--radius-s)`，`background: var(--fill-2)`，无边框；聚焦时 `outline: 2px solid var(--accent)`。下拉选择不用原生 `<select>` 的外观时，菜单为第 3 层浮层，项高 `--row-h`，选中项左侧对勾。

开关：宽 `--switch-w`（28px）高 `--icon`，`--radius-full`，关为 `--fill`，开为 `--ok`；滑块白色圆。

程序输出区（日志）：

```css
.log { flex: 1; min-height: 0; margin: 0; padding: var(--space-3); overflow: auto;
  border-radius: var(--radius-m);
  background: var(--terminal-bg); color: var(--terminal-fg);   /* 两种主题都是深色 */
  font: var(--text-mono); white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }
```

- 追加输出不加动画；用户在底部附近（40px 内）时自动跟随到底，向上翻看时不跳动。
- 同一帧的多块输出合并后一次写入（`requestAnimationFrame`），保留最后约 40 万字符，丢弃更早的。
- 不解析 ANSI 颜色时，应当剥除 `\x1b[…m` 等转义序列。

空状态：一个 `--icon-large` 图标（`--label-3`）+ 一行标题（`--text-large`、`--label-2`），最多再加一个按钮。不写说明段落。内容还在读取时不显示空状态，在原位显示“进行中”图标（8.7）。

错误行：失败图标 + 两段式文字，`--text-footnote`，`--danger`；不整块变红。

### 8.7 动态图标

动态图标代替状态文字。能用图标表达的状态就不写“处理中”“正在保存”这类文字行。

规格：16×16 网格，SVG，`fill: none; stroke: currentColor; stroke-width: var(--stroke); stroke-linecap: round; stroke-linejoin: round`。自绘，不引入图标库或图标字体（Lucide 等可作形状参考）。同一位置同一时间只有一个图标。状态存在时播放，状态结束即停；一次性动画播一次后停在终态。

状态映射（形状、动画、颜色固定，插件必须用相同的形状表达相同的状态）：

| 状态 | SVG（viewBox 0 0 16 16） | 动画 | 颜色 |
| --- | --- | --- | --- |
| 空闲 | `<circle cx="8" cy="8" r="3"/>` | 无 | `--label-3` |
| 进行中（运行、读取、保存、连接） | `<circle cx="8" cy="8" r="5.5" pathLength="4" stroke-dasharray="3 1"/>` | 旋转 `--loop-spin` 线性循环 | `--label-2` |
| 等待（等别处完成：登录、设备、外部程序回应） | `<circle cx="8" cy="8" r="4.5"/>` | `scale(1→0.75→1)` `--loop-breathe` 循环 | `--label-2` |
| 生成中 / 持续产出 | 三条竖线 `M4 4v8`、`M8 4v8`、`M12 4v8` | `scaleY` 依次起伏 `--loop-bars` | `--ok` |
| 待处理（等用户） | 实心圆 r2.5 + 同心空心圆 r2.5 | 外环放大淡出两次后静止 | `--accent` |
| 完成 | `<path d="M3 8.5l3.2 3.2L13 4.8" pathLength="1"/>` | `stroke-dasharray:1` 的 `stroke-dashoffset 1→0`，`--dur-3`，一次 | `--ok` |
| 失败 | `<path d="M4 4l8 8M12 4l-8 8"/>` | 水平抖动 ±`--shake` 一次，`--dur-3` | `--danger` |
| 已断开 | 断开的链条 | 无 | `--danger` |
| 警告 | 三角 + 竖线 + 点 | 无 | `--warn` |

```css
.state-icon { width: var(--icon); height: var(--icon); fill: none; stroke: currentColor;
  stroke-width: var(--stroke); stroke-linecap: round; stroke-linejoin: round; overflow: visible; }
.state-icon > * { transform-box: fill-box; transform-origin: center; }
.state-icon .spin { animation: spin var(--loop-spin) linear infinite; }
.state-icon .draw { stroke-dasharray: 1; animation: draw var(--dur-3) var(--ease-out) both; }
.state-icon .shake { animation: shake var(--dur-3) var(--ease-move); }
.state-icon[data-still] * { animation: none; }       /* 恒定标记用的静态帧 */
@keyframes spin { to { transform: rotate(360deg); } }
@keyframes draw { from { stroke-dashoffset: 1; } to { stroke-dashoffset: 0; } }
@keyframes shake { 25% { transform: translateX(calc(var(--shake) * -1)); } 75% { transform: translateX(var(--shake)); } }
```

使用判定：

| 情形 | 做法 |
| --- | --- |
| 等待超过 1 秒才有结果 | 进行中图标。通常一帧内完成的操作不画，避免闪烁 |
| 操作有明确结果（复制、保存、运行结束） | 结果图标播一次；不弹提示、不加文字 |
| 被选中、进入视图或激活（自绘标签、展开的区域） | 图标自身弹跳一次（0.78 → 1.12 → 1，`--spring-pop`），不循环 |
| 状态从静态帧变为动态 | 图标自身弹一下再进入循环，避免形状硬切 |
| 高频、瞬时、可在原位察觉（打字、滚动、悬停） | 不动 |
| 没有状态 | 不动。不用动态图标作装饰 |

- 图标弹跳播放一次后停在终态；减弱动效时只保留颜色变化。
- 进行中的图标旁可以接用时（`1:27`，等宽数字），不接“构建中”这类文字。
- 动作图标原位变形，不换成文字按钮：复制 → 对勾、刷新 → 自转、删除 → 确认。
- 状态变化写入 `role="status"` 或 `aria-live="polite"` 区域（可以是图标旁的文字本身，或视觉隐藏的文本）。

### 8.8 插件图标（`icon`）

- 在功能列表中以 36×36 显示在 `--radius-s` 圆角容器里（`object-fit: contain`）。建议 SVG，`viewBox="0 0 36 36"`；位图至少 72×72。
- 列表图标不能读取主题令牌（它作为 `<img>` 显示），因此必须在浅色和深色底上都可辨认：要么自带不透明底（如 `--accent` 浅色值 `#c2521c` 底 + 白色线条），要么用中灰 `#8e8e96` 单色线条。
- 线条风格与 8.7 一致：圆头圆角，描边约为尺寸的 1/16。
- 没有 `icon` 时显示通用的四宫格图标。

### 8.9 可访问性

- 全部操作可用键盘完成；Tab 顺序与视觉顺序一致；焦点环 2px `--accent`，偏移 1px，不得移除。
- 图标按钮有 `aria-label` + `title`；装饰性 SVG 加 `aria-hidden="true"`。
- 页面 `<html lang="zh-CN">`。
- 遵循 `prefers-reduced-motion` 与 `prefers-contrast: more`（后者时不依赖 `--label-3` 承载必要信息）。
- 可交互目标不小于 `--control-h-compact`（24px；触屏 32px）。
- 文字可选中仅限内容（日志、路径、结果）；控件上 `user-select: none`。

## 9. 移植现有网页工具

把已有的网页工具（例如 GAIA 项目的 `fw-studio`）改写为功能插件：

1. **定位**：在项目内建 `.ccdeck/features/<id>/`，id 用工具名（`fw-studio`）。界面名用中文功能名（如“固件工作台”），符合 3 和 8.2。
2. **静态化**：把前端构建为纯静态文件输出到插件目录，配置相对基础路径（4.2）。删除开发服务器、热更新、Service Worker。
3. **后端替换**：原来由后端 HTTP 服务完成的事，按以下顺序选择：
   1. 读写项目文件 → `ccdeck.fs`。
   2. 一次性命令（编译、烧录、转换、查询）→ `ccdeck.exec` 调用项目已有的脚本 / CLI，输出写进日志区，结果需要结构化时让脚本输出 JSON（单独一行，或写入临时文件后 `fs.read`）。
   3. 必须常驻的服务（串口监视、仿真器、长连接）→ 用 `exec` 启动现有服务进程，监听 `127.0.0.1` 的端口，页面用 `fetch` / `WebSocket` 访问。服务必须允许来源 `http://ccdeck.localhost`（macOS / Linux 为 `ccdeck://localhost`）的跨域请求（CORS `Access-Control-Allow-Origin`）。页面卸载时服务被终止（6.5）；端口冲突时提示两段式错误。
4. **界面改写**：按第 8 节替换颜色、字体、间距、按钮、列表、状态显示；删除工具自带的顶栏标题、返回按钮、主题切换（主题跟随 CCDeck）；用动态图标替换“加载中…”文字和转圈 GIF；文案改为 8.2 规则。保留工具的功能与信息结构。
5. **平台**：工具依赖的外部程序（`python`、`arm-none-eabi-gcc`、烧录器 CLI）在 `ready` 后探测一次（如 `exec({program:"python",args:["--version"]})`），不可用时对应操作显示空状态或两段式错误，而不是让按钮失效无说明。
6. **配置**：工具原有的配置文件留在项目中原位置，用 `fs` 读写；页面私有的界面偏好放 `localStorage`，键加前缀（5.4）。
7. **大型前端框架**（React、Vue 等）可以用，产物控制在合理大小（首屏 JS 建议不超过 1 MiB）。

## 10. 开发与调试

- 新建或修改清单后：功能列表点“重新扫描”。修改页面文件后：功能栏点“重新加载”（运行中的程序会被终止）。
- CCDeck 的开发版（`npm run tauri dev`）中可右键“检查”打开 DevTools，在控制台顶部的上下文下拉框中选择插件 iframe（`ccdeck.localhost`）即可调试插件。发行版不提供 DevTools。
- 浏览器中直接打开 `index.html` 可以调样式（此时 `window.ccdeck` 不存在，令牌用 CSS 回退值），但桥接功能只能在 CCDeck 中验证。
- 用 `console.error` 记录诊断信息；不要把调试输出留在界面上。
- 插件目录应当加入版本控制。若插件由源码构建，构建产物也要提交，或在项目文档中写明构建命令，否则别人拉取后扫描会报 `entry 指向的文件不存在`。

## 11. 完整示例

CCDeck 仓库自带示例：`.ccdeck/features/build/`——双端构建（运行 `build.bat`，构建 Windows 安装包与 Android APK）。它演示了：清单与图标；令牌与回退值；按钮、状态图标（空闲 / 进行中 / 完成 / 失败）与用时；`cmd.exe` + `chcp 65001` + 内层 `cmd` 运行批处理；流式日志（逐帧合并、跟随到底、截断）；停止（整树终止）；平台判断与 CCDeck 外打开时的空状态；减弱动效。

最小模板：

```html
<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>示例</title>
    <style>
      *, *::before, *::after { box-sizing: border-box; }
      html, body { height: 100%; margin: 0; }
      body { background: var(--surface); color: var(--label); font: var(--text-body);
        -webkit-font-smoothing: antialiased; user-select: none; }
      button { margin: 0; padding: 0; border: 0; background: none; color: inherit; font: inherit; }
      :focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
      .page { display: flex; flex-direction: column; gap: var(--space-3); height: 100%;
        padding: var(--space-4) var(--space-5) var(--space-5); }
      /* 8.6 的 .btn、.log，8.7 的 .state-icon …… */
      @media (max-width: 640px) { .page { padding: var(--space-3); } }
      @media (prefers-reduced-motion: reduce) {
        *, *::before, *::after { animation: none !important; transition-duration: var(--dur-2) !important; }
      }
    </style>
  </head>
  <body>
    <main class="page">
      <div class="bar"><button class="btn accent" id="run" disabled>运行</button></div>
      <pre class="log" id="log" aria-label="输出"></pre>
    </main>
    <script type="module">
      const ccdeck = window.ccdeck;
      const log = document.getElementById("log");
      const run = document.getElementById("run");
      if (ccdeck) {
        await ccdeck.ready;
        run.disabled = false;
        run.onclick = () => {
          run.disabled = true;
          const p = ccdeck.exec(
            ccdeck.platform === "windows"
              ? { program: "cmd.exe", args: ["/d", "/c", "chcp 65001>nul & cmd /d /c git status"] }
              : { program: "git", args: ["status"] },
          );
          p.onData(({ data }) => (log.textContent += data));
          p.onExit(() => (run.disabled = false));
        };
      }
    </script>
  </body>
</html>
```

## 12. 提交前检查清单

结构与清单：

- [ ] 路径为 `<项目>/.ccdeck/features/<id>/`，id 符合 `^[a-z0-9][a-z0-9-]{0,47}$`
- [ ] `plugin.json` 合法；`name` 2–8 字，无“插件”“工具”字样；`description` 一行无句号
- [ ] `entry`、`icon` 为相对路径且文件存在；CCDeck 中“重新扫描”后无错误行

加载与运行：

- [ ] 所有资源引用为相对路径，无以 `/` 开头的 URL，无硬编码令牌或主机名
- [ ] 不依赖 CDN 和网络即可打开
- [ ] `window.ccdeck` 不存在时显示空状态；读取 `project` / `platform` 前 `await ccdeck.ready`
- [ ] 页面加载时不运行有副作用的程序；破坏性操作有原位二次确认
- [ ] Windows 上经 `cmd.exe` / PowerShell 运行的命令已切换 UTF-8 输出，中文无乱码
- [ ] `npm` 等 `.cmd` 程序经 `cmd.exe /d /c` 运行
- [ ] 运行中的按钮禁用，有“停止”；停止后子进程全部结束
- [ ] 找不到外部程序时显示两段式错误
- [ ] 不支持的平台显示空状态
- [ ] `localStorage` 键带 `<项目名>:<id>:` 前缀
- [ ] 不调用 6.8 中的应用内部命令；未使用 `alert` / `confirm` / `prompt`

界面（第 8 节）：

- [ ] 颜色、字号、间距、圆角、时长全部引用令牌
- [ ] 浅色、深色主题都检查过；日志区两种主题都是深色
- [ ] 没有页面大标题、返回按钮、重新加载按钮（功能栏已有）
- [ ] 没有 1px 实线边框分组；层级靠底色、材质和间距
- [ ] 一屏最多一个强调色按钮；语义色都配有形状
- [ ] 文案符合 8.2：书面语、无感叹号、按钮 ≤4 字、错误两段式、术语一致
- [ ] 状态用 8.7 的动态图标，没有“加载中…”“处理中”文字行；超过 1 秒的等待有进行中图标
- [ ] 进场、选择、松手回弹使用 8.4 的弹簧令牌；同一类动作用同一条曲线
- [ ] 列表首屏交错进场最多 6 项；满足 8.4 的例外之外，不对大面积布局做尺寸过渡
- [ ] 循环动画只动 `transform` 与 `opacity`，离开视窗时暂停
- [ ] 选中或激活时图标自身弹跳一次；动态图标从静态帧变为动态时没有形状硬切
- [ ] 开启减弱动效后信息完整
- [ ] 宽 360px 与 1600px 下都可用；窄窗口无横向滚动
- [ ] 全部操作可用键盘完成；焦点环可见；图标按钮有 `aria-label` 和 `title`
- [ ] 状态变化写入 `role="status"` / `aria-live` 区域

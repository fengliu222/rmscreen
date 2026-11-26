# rmscreen

电脑上的 agent 用它把一页 HTML 推到第二块屏（reMarkable 2）上；用户在屏上点了按钮，它把这件事写成一行字，输入到当初推这页的那个 agent 所在的 Rex 窗口里。

任何能跑命令的 agent 都能用。消息的路径、字段和上限见仓库的 `protocol/README.md`；页面怎么写见 `skill/`。

## 安装

```sh
cli/install.sh            # 编译成单个可执行文件，放到 ~/.local/bin/rmscreen
cli/install.sh /some/dir  # 放到别的目录
```

需要 Bun。编译出来的文件不依赖 Bun。

## 命令

### `rmscreen setup <Server 地址>`

绑定 Server，例如 `rmscreen setup https://rmscreen.xxx.workers.dev`。地址末尾的斜杠会去掉。

第一次运行时生成屏名：24 位随机的小写字母和数字。之后再运行只换地址，屏名不变。换了地址时，正在跑的监听进程会被停掉，记下的操作序号也会清掉（它们属于旧的 Server）。

最后会连一次 Server 确认地址可用。连不上时配置照样保存，但会打印原因，退出码 1。

### `rmscreen info`

打印 Server 地址、屏名的前 4 位、设备在不在线、设备上的当前页、监听进程在不在跑，以及登记了哪些命令。连不上 Server 时退出码 1。

监听进程在跑、但已经超过 60 秒没能确认和 Server 连着时（比如网络断了、一直重连不上，或者启动以来就没连上过），不只写「在跑」，而是写成「在跑（pid 1234），但已经 3 分钟没连上 Server（日志：…/listen.log）」，原因看日志。

### `rmscreen show <文件.html> [--title 标题]`

推一页。依次做这些事：

1. 读文件。不存在或超过 512 KB（按字节算）时报错，什么都不发。
2. 检查页面里点了会被上报的属性：可点元素（带 `data-action`、`data-toggle`、`data-run` 的元素，链接，`input`）的 `id`、`data-action`、`data-name`、`data-value`，以及 `input` 的 `name`、`value`，按 HTML 的规则解码后不能有换行和控制字符、最多 200 个字符；`data-run` 只能用小写字母、数字和连字符；链接不能有控制字符、最多 2000 个字符。不符合就报错，什么都不发（这些点了也送不回 agent）。链接不是 `https`、`data-run` 在本机没有登记命令时只在标准错误里提醒一句，照常推送。属性里的字符引用（`&amp;`、`&#10;` 这类）按 HTML 的规则解码后再检查；拿不准浏览器会解码成什么的写法（`&NewLine;`、`&colon;` 等不常见的具名引用，`&#x85;` 这种会被浏览器换成别的字符的数字）直接报错，请改成直接写字符，`&` 本身写成 `&amp;`。
3. 定标题：`--title` 优先，没有就取 HTML 里 `<title>` 的内容，多余的空白和换行合成一个空格；都没有就没有标题。标题最多 100 个字符，不能有控制字符。
4. 生成一个 UUID 作为这页的 id。
5. 记下绑定：这个 id 是从哪个 Rex 窗口推的（环境变量 `REX_BLOCK`；不在 Rex 里就是空）。
6. 把 HTML 原样存一份到历史目录。
7. 发给 Server。Server 最多等设备 3 秒的回执。
8. 监听进程没在跑就在后台启动一个。

标准输出先打印一行 JSON，再打印一句给人看的话：

```json
{"id":"3f2c8a1e-6b4d-4e2a-9c71-0d5e8b2f4a10","device":"online","displayed":true,"screens":1,"truncated":false,"error":null}
```

| 情况 | 那句话 | 退出码 |
| --- | --- | --- |
| 设备显示好了 | 已显示，共几屏（超过 8 屏会说截掉了） | 0 |
| 设备在线，3 秒内没回执 | 已发给设备，但没收到回执 | 0 |
| 设备不在线 | 页面已存在 Server 上，设备连上后会显示 | 0 |
| 设备排不出这一页（`error` 不为 `null`） | 设备没能显示这一页，以及设备给的原因 | 1 |
| 连不上 Server（10 秒内没有响应也算） | 打印到标准错误，绑定删掉，历史那份保留 | 1 |

### `rmscreen status <文字>`

在设备的状态条上显示一行字。最多 80 个字符，不能有换行和控制字符，不符合时在本地就报错，不发。`rmscreen status ""` 清除。每推一页新页面，Server 会自动清掉状态文字。

### `rmscreen screenshot <输出.png>`

取设备当前的截图存成 PNG。设备不在线或 5 秒内没回时报错，退出码 1。

### `rmscreen listen [--assume-ready]`

在前台运行监听进程，日志同时写到标准错误和 `listen.log`。平时不用手动跑：`show` 和 `wait` 发现它没在跑会自动在后台启动。同一个配置下只会有一个在跑，第二个启动时发现已有的就退出（退出码 0）。

`--assume-ready` 只给不会上报状态的非 agent 窗口用（集成测试里跑 `cat` 的窗口）：窗口还在就当作可以输入。不要对真的 agent 窗口用它。

### `rmscreen wait [--timeout 秒]`

给不在 Rex 里运行的 agent 用。等下一条「没有绑定窗口」的操作（即推这页时不在 Rex 里），拿到就打印成一行 JSON 并从待处理里删掉，退出码 0；默认最多等 240 秒，超时退出码 2。

```json
{"seq":7,"time":"2026-11-26T02:10:33.120Z","page_id":"…","kind":"action","action":"approve","element":"btn-approve","values":{"draft":true},"system":null,"title":"说明书进度","line":"[rmscreen] 用户在第二块屏上点了「approve」。…"}
```

## 操作怎样回到 agent

1. `show` 推每一页时记下「这页的 id 是哪个 Rex 窗口推的」（`state/pages/<id>.json`）。
2. 监听进程一直连着 Server。用户在屏上点了带 `data-action` 的元素，Server 把这条操作推过来。
3. 监听进程按操作里的页面 id 找到那个窗口，先问 Rex 窗口里的 agent 现在什么状态，只有它停在自己的输入处、并且报这个状态的程序就是现在前台的程序时，才输入下面这一行并回车（agent 退出后 Rex 还会留着它最后的「空闲」，这时前台已经是 shell，不能输入）：

```text
[rmscreen] 用户在第二块屏上点了「<action>」。页面：<标题>（<页面 id>）。当前选择：<页面上所有开关的值，紧凑 JSON>
```

没有标题时写「未命名」。整行超过 600 个字符时，「当前选择」换成 `{"…":"内容过长，已省略"}`。

什么情况下不输入：

| 情况 | 怎么处理 |
| --- | --- |
| 开关、单选的变化（`kind` 为 `change`） | 只写日志 |
| 操作里有控制字符（换行、ESC 等），或某一项超过 200 个字符 | 整条丢弃，写日志，一个字都不输入 |
| agent 正在干活、停在权限确认框上、还在启动界面、已经退出，或查不清状态 | 放进 `pending/`，每 3 秒再看一次，空闲了就按原来的顺序补送；同一个窗口里前面的没送出去，后面的也等着。10 分钟后还送不出去就不再试，留在 `pending/` 里 |
| 窗口已经关了 | 留在 `pending/` 里，不再试 |
| 推这页时不在 Rex 里 | 留在 `pending/` 里，用 `rmscreen wait` 取 |
| 本机没有这页的绑定（比如是别的电脑推的） | 留在 `pending/` 里 |

几条保证：

- 监听进程重启后，从 `listener.json` 记的序号接着取，停着期间发生的操作会补上，已经处理过的不会再来。还在重试期内的挂起操作接着重试。
- 第一次运行时不重放 Server 上已有的旧操作，从当时的最后一条之后开始。
- 输入是「至多一次」：先从 `pending/` 删掉再输入。万一恰好在这一步崩溃，这条会丢，但不会往 agent 里输两遍。
- 连不上 Server 时不退出，按 1、2、4、8、16、30、30… 秒的间隔重连。
- 连接悄悄不通也能发现：网络中途出了问题时，TCP 连接可能还显示连着，但什么都过不来，也不会收到断开的通知。所以监听进程每 20 秒发一次 WebSocket 协议自带的 ping，Server 那边由 Cloudflare 的运行时自动回 pong（不唤醒休眠的 Durable Object，Server 的代码不用管）。从发起连接起，45 秒内什么都没收到（连上、pong、操作都算），就在日志里写一行「45 秒没有收到 Server 的任何东西，认定连接不通，断开重连」，关掉这条连接，按上面的间隔重连。重连时带着记下的序号，不通的这段时间里发生的操作会补上，只输入一次。ping 和 pong 不写日志。
- 每次确认连接是好的（连上、收到 pong 或操作），`listener.json` 的 `alive_at` 记下时间，`rmscreen info` 用它判断是不是太久没连上。

## 系统动作：打开链接、执行登记的命令

页面里有些元素点了之后不交给 agent，而是由监听进程在电脑上直接做一件事（协议见 `protocol/README.md` 的「系统动作」）：

| 页面里的写法 | 点了之后 |
| --- | --- |
| `<a href="https://…">` | 用默认浏览器打开这个链接（macOS 的 `open`） |
| `data-run="名字"`（任意元素） | 执行 `config.json` 里登记在这个名字下的命令 |

登记命令：在 `~/.config/rmscreen/config.json` 里加一项 `commands`，名字只能用小写字母、数字和连字符，值是程序和参数组成的数组：

```json
{
  "server": "https://…",
  "screen": "…",
  "commands": {
    "open-report": ["open", "/Users/me/Desktop/report.pdf"],
    "build": ["make", "-C", "/Users/me/project", "build"]
  }
}
```

`rmscreen info` 会列出登记了哪些名字。改了 `commands` 不用重启监听进程，每次执行时现读。

安全规则：Server 没有登录，知道屏名的人能冒充设备发任何操作，所以电脑只做页面作者本来就放在页面上的事。

- `show` 推页面时，把页面里所有 `<a>` 的 `href` 和所有 `data-run` 的值记进这页的绑定（用 HTML 解析器取，字符引用按 HTML 的规则解码，和设备看到的一致）。
- 打开链接：这个链接必须逐字出现在这页里，并且是 `https` 链接。`http`、`javascript:`、`file:` 等其他协议一律不打开。
- 执行命令：这个名字必须出现在这页的 `data-run` 里，并且在 `commands` 里登记过。按登记的数组启动，不经过 shell，操作里的任何内容都不会拼进命令；工作目录是推这页时所在的目录；输出追加到 `listen.log`。
- 查不到这页的绑定（比如是别的电脑推的页面）时什么都不做。
- 不符合的一律丢弃，只在 `listen.log` 里记一行。
- 系统动作不输入到 agent 的窗口，和窗口状态无关，收到就处理。先记下序号再执行：监听进程恰好在这时崩溃，这个动作会漏掉，但不会执行两遍。

环境变量 `RMSCREEN_OPEN_CMD` 可以把「打开链接」用的程序换掉（默认 `open`），只为测试：集成脚本用它换成一个往文件里记参数的小脚本，免得真的弹出浏览器。

## 文件放在哪

| 目录 | 放什么 |
| --- | --- |
| `~/.config/rmscreen/` | `config.json`：`{ "server": "…", "screen": "…" }`，可以再加 `commands`（见「系统动作」） |
| `~/.local/state/rmscreen/` | `pages/<id>.json`：每页的绑定（标题、窗口、源文件、推的时间和目录、页面里的链接和 `data-run`）；`listener.json`：处理到的操作序号，和最后一次确认连着 Server 的时间；`listener.pid`；`listen.log`：监听进程的日志；`listen.out`：后台监听进程的标准输出和错误（只用来留崩溃信息）；`pending/<序号>.json`：没能输入的操作和原因 |
| `~/.local/share/rmscreen/history/` | `<YYYY-MM-DD>/<HHMMSS>-<id 前 8 位>.html`：推过的每一页 |

设了环境变量 `RMSCREEN_HOME` 时，三个目录分别换成它下面的 `config/`、`state/`、`history/`。测试时一定要设它。

## 屏名为什么是随机的

Server 不做登录。谁知道屏名，谁就能往这块屏推页面、读它的操作，甚至冒充设备往你的 agent 里送一行字。所以屏名是 `setup` 时生成的随机串，是别人找不到这块屏的唯一门槛。它不会出现在 `rmscreen` 任何命令的输出和日志里，`info` 只显示前 4 位（`device/bin/rmscreen-device` 的 `install`、`status`、`logs` 会打印完整的屏名）。不要把 `config.json` 或带屏名的地址贴到公开的地方。

输进 agent 的那一行另外限制成固定格式、只有一行，就算有人冒充设备，也只能让 agent 看到一句「用户点了某个按钮」。

## 测试

只有一个黑盒的集成脚本，不写单元测试：

```sh
bun run --cwd cli e2e        # 自己起 wrangler dev、编译 rmscreen、开一个 Rex 窗口当 agent 的窗口，跑完所有场景再清理
bun run --cwd cli typecheck
```

要在 Rex 里运行（它要开窗口）。脚本只往自己新开的、跑 `cat` 的窗口里输入，不会碰运行它的那个窗口。

集成脚本里的「agent 窗口」是 Rex 新开的、跑 `cat` 的窗口。要测真的状态判断时，窗口先用 `printf` 发 OSC 7501 转义序列向 Rex 报一个状态（`idle`、`working`、`blocked`），再 `exec` 成 `cat`，这样空闲、在忙后变空闲、停在确认框、agent 已退出这几种情况都走真的 `rex` 查询。

「连接悄悄不通」的场景在监听进程和 `wrangler dev` 之间放一个场景自己起的 TCP 转发，让它停止转发任何数据但不关连接；往返间隔、认定不通的时间和 `info` 的阈值用 `RMSCREEN_PING_MS`、`RMSCREEN_DEAD_MS`、`RMSCREEN_STALE_MS` 调小（只给测试用，默认 20、45、60 秒）。

测不了的：真的 Claude Code 停在权限确认框上、Codex 等别的 agent 的状态上报（见 `test/rex.manual.md`）。

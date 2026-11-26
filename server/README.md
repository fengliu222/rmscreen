# 第二块屏的 Server

电脑上的 `rmscreen` 和 reMarkable 上的渲染程序之间的转发层。它只做三件事：

- 收 CLI 推来的页面和状态文字，转给设备；
- 收设备上报的操作，编上序号存下，实时推给电脑上的监听进程；
- 替 CLI 向设备要截图。

它不看页面的 HTML，也不解释操作里的 `action` 和 `values`，只检查消息的结构，然后原样存、原样转。

实现是一个 Cloudflare Worker 加一个 Durable Object 类 `Screen`，每块屏一个实例，按屏名取。每块屏只存：当前这一份页面、状态文字、最近 200 条操作。不存页面历史。

接口、消息格式、状态码和各种上限都写在仓库的 `protocol/README.md` 里，这里不重复。

## 本地跑起来

在仓库根目录：

```sh
bun install
bun run --cwd server dev                # wrangler dev，默认 http://localhost:8787
bun run --cwd server dev --port 8799    # 8787 被占用时换一个端口
```

本地的数据存在 `server/.wrangler/` 下，删掉就是一块干净的屏。

## 假设备

手工联调时用它扮演 reMarkable（要先 `bun install`，它用 `ws` 包）：

```sh
node server/scripts/fake-device.mjs --url ws://localhost:8787 --screen demo-1
```

它连上后发 `hello`；收到页面就打印页面的 id、标题和 HTML 字节数，并回 `displayed`（1 屏、没有截断）；收到状态文字就打印；收到截图请求就回一张 1×1 的 PNG。

在它的终端里输入 `action <名字> [JSON 形式的 values]`，就以最近收到的那份页面发一条 `kind: "action"` 的操作，例如：

```text
action go {"x":true}
```

还可以输入 `open <href>` 或 `run <名字>`，以系统动作（`kind: "system"`）上报「点了链接」或「点了带 `data-run` 的元素」，例如 `open https://example.com`、`run open-report`。

然后可以这样看到这条操作：

```sh
curl -sS 'http://localhost:8787/v1/screens/demo-1/events?after=0'
```

CLI 部分用这个脚本测自己的东西，所以它的参数和行为不要再改。

## 测试

只有一个黑盒的集成脚本，不写单元测试：

```sh
bun run --cwd server e2e         # 自己起 wrangler dev（随机端口、临时存储），跑完所有场景再关掉
bun run --cwd server typecheck
```

脚本用真的 HTTP 和 WebSocket 扮演 CLI、设备和监听进程，样例直接读 `protocol/fixtures/`。任何一个场景不符合，会打印是哪个场景、期望什么、实际什么，并以非零码退出。

有一件事本地测不了：Durable Object 休眠后被消息唤醒。代码按「醒来后内存是空的」来写（当前页、状态文字、操作都在存储里，连接是设备还是监听进程靠 WebSocket 的 tag 区分，屏名存在设备连接的 attachment 上），但要部署到 Cloudflare 后才能实际验证。

## 部署

部署由用户决定。执行前先核对 wrangler 登录的是哪个账号：

```sh
cd server
bunx wrangler whoami
bunx wrangler deploy
```

部署后的地址形如 `https://rmscreen.<账号的 workers.dev 子域>.workers.dev`。各方这样连：

- CLI：`https://rmscreen.<子域>.workers.dev/v1/screens/<屏名>/…`
- 设备：`wss://rmscreen.<子域>.workers.dev/v1/screens/<屏名>/device`
- 监听进程：`wss://rmscreen.<子域>.workers.dev/v1/screens/<屏名>/listen?after=<seq>`

## 没有登录，屏名就是门槛

Server 不做登录，不要口令。谁知道屏名，谁就能往这块屏推页面、读它的操作，甚至冒充设备往电脑上的 agent 里送操作。所以屏名必须是一串随机字符（由 CLI 安装时生成），不要用 `desk`、`demo` 这种猜得到的名字，也不要把带屏名的地址贴到公开的地方。

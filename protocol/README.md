# 第二块屏的消息约定

这份文档写的是电脑、Server、设备三方之间来回传的全部消息。电脑上的 `rmscreen` 把页面和状态文字交给 Server，Server 转给 reMarkable 上的程序，用户在屏上的操作沿反方向回到电脑。`schema/` 写每种消息的结构，`fixtures/` 是每种消息的样例，三者说的是同一件事；这份文档里的每个 JSON 例子都原样拷自 `fixtures/`，例子下面注明了文件名。

目录里有两样东西：

- `schema/`：每种消息一个 JSON Schema（2020-12）文件，文件名就是消息名。每个文件自带它用到的 `$defs`，不引用别的文件，可以单独读。
- `fixtures/`：合法样例，命名是 `<消息名>.<说明>.json`。`fixtures/invalid/` 里是不合法的反例，命名相同。

## 三方和三条连接

三方是：电脑（`rmscreen` 命令，以及它常驻的本地监听进程）、Server、设备（reMarkable 2 上的渲染程序）。

| 连接 | 传什么 | 方式 | 谁发起 |
| --- | --- | --- | --- |
| CLI → Server | 推页面、推状态文字、查状态、取截图、取已有的操作 | HTTPS 请求 | CLI |
| Server ↔ 设备 | 下发页面、状态文字、截图请求；上报回执、操作、截图 | 一条 WebSocket | 设备主动连，断了自动重连。设备上不开端口 |
| Server → 本地监听进程 | 实时推送操作 | 一条 WebSocket | 监听进程主动连 |

通用规则：

- 所有消息都是 JSON 对象，UTF-8 编码。WebSocket 上一条消息占一个文本帧；唯一的例外是截图的图片数据，单独占一个二进制帧。
- 字段名用小写加下划线。
- 时间是 RFC 3339、UTC、毫秒精度，形如 `2026-11-26T02:10:33.120Z`。
- 页面的 `id` 由 CLI 生成，是 UUID：小写、带连字符，共 36 个字符。
- 屏的名字（路径里的 `:screen`）匹配 `^[a-z0-9-]{1,64}$`。
- Server 不解析页面的 HTML，也不解释 `action` 和 `values`，只负责存和转发。

## HTTP 接口

| 方法和路径 | 请求 | 返回 | schema |
| --- | --- | --- | --- |
| `GET /v1/screens/:screen` | 无 | 200：这块屏的状态 | `http-screen-info` |
| `PUT /v1/screens/:screen/page` | 页面 | 200：推送结果；400；413：页面超过 512 KB | `http-put-page-request`、`http-put-page-response` |
| `PUT /v1/screens/:screen/status` | 状态文字 | 200：设备在不在线；400 | `http-put-status-request`、`http-put-status-response` |
| `GET /v1/screens/:screen/events?after=<seq>&wait=<秒>` | 无 | 200：已有的操作 | `http-events-response` |
| `GET /v1/screens/:screen/screenshot` | 无 | 200：`image/png`；504：设备不在线，或 5 秒内没回 | 无 |
| `GET /v1/screens/:screen/device`（WebSocket 升级） | 无 | 101，之后见「Server 和设备之间的消息」 | 无 |
| `GET /v1/screens/:screen/listen?after=<seq>`（WebSocket 升级） | 无 | 101，之后见「Server 推给本地监听进程的消息」 | 无 |

出错时：

- 屏名不符合上面的规则，或路径不存在：404。
- 请求体不是合法的 JSON、缺字段、字段类型不对、`id` 不是 UUID、`title` 或状态文字超长、状态文字含控制字符：400，响应体里 `error` 固定为 `"bad_request"`，`message` 是给人看的原因：

```json
{
  "error": "bad_request",
  "message": "id 不是 UUID"
}
```

样例：`fixtures/http-error.bad-request.json`

- 404、413、504 只约定状态码，响应体不作约定，调用方不要依赖它。

### 查一块屏的状态

`GET /v1/screens/:screen` 返回设备在不在线（`device` 为 `"online"` 或 `"offline"`）、Server 存着的当前页（没有时为 `null`）、这块屏最后一条操作的序号（还没有操作时为 `0`）。

```json
{
  "device": "online",
  "page_id": "3f2c8a1e-6b4d-4e2a-9c71-0d5e8b2f4a10",
  "last_seq": 42
}
```

样例：`fixtures/http-screen-info.online.json`

### 推一页

请求体里 `id` 和 `html` 必填，`title` 可选，最多 100 个字符。

```json
{
  "id": "3f2c8a1e-6b4d-4e2a-9c71-0d5e8b2f4a10",
  "html": "<p>只有一句话的页面</p>"
}
```

样例：`fixtures/http-put-page-request.no-title.json`

Server 把它存为这块屏的当前页。每块屏只留一份当前页，新的替换旧的。然后：

- 设备在线：Server 下发 `page`，最多等 3 秒看设备的回执。等到了 `displayed`，返回 `displayed: true`，并带上回执里的 `screens`、`truncated`；没等到，返回 `displayed: false`，这两项为 `null`。
- 设备回了 `page_error`：不等满 3 秒，立刻返回 `displayed: false`，`screens`、`truncated` 为 `null`，`error` 是设备给的 `message`。
- 设备不在线：立刻返回 `device: "offline"`，不等。设备连上后会自动拿到当前页。

`last_seq` 是这一页送出那一刻这块屏已有的最后一条操作的序号。`error` 只在设备回了 `page_error` 时是字符串，其余情况为 `null`。

设备在线、已显示：

```json
{
  "id": "3f2c8a1e-6b4d-4e2a-9c71-0d5e8b2f4a10",
  "device": "online",
  "displayed": true,
  "screens": 1,
  "truncated": false,
  "error": null,
  "last_seq": 41
}
```

样例：`fixtures/http-put-page-response.online-displayed.json`

设备在线、3 秒内没回执：

```json
{
  "id": "3f2c8a1e-6b4d-4e2a-9c71-0d5e8b2f4a10",
  "device": "online",
  "displayed": false,
  "screens": null,
  "truncated": null,
  "error": null,
  "last_seq": 41
}
```

样例：`fixtures/http-put-page-response.online-timeout.json`

设备在线、显示不出来：

```json
{
  "id": "3f2c8a1e-6b4d-4e2a-9c71-0d5e8b2f4a10",
  "device": "online",
  "displayed": false,
  "screens": null,
  "truncated": null,
  "error": "排版失败：HTML 解析出错",
  "last_seq": 41
}
```

样例：`fixtures/http-put-page-response.page-error.json`

设备不在线：

```json
{
  "id": "3f2c8a1e-6b4d-4e2a-9c71-0d5e8b2f4a10",
  "device": "offline",
  "displayed": false,
  "screens": null,
  "truncated": null,
  "error": null,
  "last_seq": 41
}
```

样例：`fixtures/http-put-page-response.offline.json`

### 推状态文字

`text` 最多 80 个字符，只能是一行（不含换行和其他控制字符，见「单行文字」），空字符串表示清除。不符合时返回 400。Server 存下这行文字（空字符串也存），设备在线就下发 `status`。返回只有 `device`，即设备在不在线。

```json
{
  "text": "正在查三家印厂的报价"
}
```

样例：`fixtures/http-put-status-request.set.json`

```json
{
  "device": "online"
}
```

样例：`fixtures/http-put-status-response.online.json`

### 取已有的操作

返回 `seq > after` 的操作，按 `seq` 从小到大。`after` 缺省为 0。`wait` 缺省为 0，最大 60：没有新操作时最多等这么多秒，等到了就立刻返回；大于 60 按 60 算。`last_seq` 是这块屏目前最后一条操作的序号。

`events` 里的每一项，就是 Server 推给监听进程的 `event` 去掉 `type` 字段（见后文）。

```json
{
  "events": [
    {
      "seq": 42,
      "time": "2026-11-26T02:10:33.120Z",
      "screen": "desk",
      "page_id": "3f2c8a1e-6b4d-4e2a-9c71-0d5e8b2f4a10",
      "kind": "action",
      "action": "expand",
      "element": "btn-expand",
      "values": {
        "focus": "印厂排期",
        "draft": true
      },
      "system": null
    },
    {
      "seq": 43,
      "time": "2026-11-26T02:10:41.508Z",
      "screen": "desk",
      "page_id": "3f2c8a1e-6b4d-4e2a-9c71-0d5e8b2f4a10",
      "kind": "change",
      "action": null,
      "element": "draft",
      "values": {
        "focus": "印厂排期",
        "draft": false
      },
      "system": null
    }
  ],
  "last_seq": 43
}
```

样例：`fixtures/http-events-response.two-events.json`

### 取截图

Server 给设备发一条 `screenshot` 请求，设备回一张 PNG，Server 原样作为响应体返回，类型 `image/png`。设备不在线时立刻返回 504；在线但 5 秒内没回，也是 504。

## Server 和设备之间的消息

设备连 `GET /v1/screens/:screen/device`（WebSocket），连上后先发 `hello`。

| 方向 | `type` | 什么时候 | schema |
| --- | --- | --- | --- |
| 设备 → Server | `hello` | 连上后的第一条 | `device-hello` |
| Server → 设备 | `page` | 有新页面，或设备连上时需要补发 | `server-page` |
| Server → 设备 | `status` | 有新状态文字，或设备连上时需要补发 | `server-status` |
| Server → 设备 | `screenshot` | 有人取截图 | `server-screenshot-request` |
| 设备 → Server | `displayed` | 一份页面显示好了 | `device-displayed` |
| 设备 → Server | `page_error` | 一份页面显示不出来 | `device-page-error` |
| 设备 → Server | `event` | 用户在屏上操作了 | `device-event` |
| 设备 → Server | `screenshot` | 回截图，紧跟一个二进制帧 | `device-screenshot-reply` |

### 连上之后

设备发 `hello`，带上协议版本 `protocol`、屏幕尺寸 `width` 和 `height`（像素），以及此刻显示的那份页面的 `id`（没有就是 `null`）。

```json
{
  "type": "hello",
  "protocol": 1,
  "width": 1404,
  "height": 1872,
  "page_id": null
}
```

样例：`fixtures/device-hello.first-connect.json`

Server 收到后：

- 有当前页，并且 `hello` 里的 `page_id` 和它不同（包括 `null`）：发 `page`。相同：不重发。
- 总是发一条 `status`，带 Server 存着的状态文字，空字符串也发。这样设备掉线期间状态被清除时，重连后旧文字也会被清掉。

### 页面和回执

`title` 是推页面时带的标题，没带就是 `null`。

```json
{
  "type": "page",
  "id": "3f2c8a1e-6b4d-4e2a-9c71-0d5e8b2f4a10",
  "html": "<p>只有一句话的页面</p>",
  "title": null
}
```

样例：`fixtures/server-page.no-title.json`

设备显示好后回 `displayed`。`screens` 是这份页面分成了几屏；一份页面最多 8 屏，超出的截掉，这时 `truncated` 为 `true`。

```json
{
  "type": "displayed",
  "id": "3f2c8a1e-6b4d-4e2a-9c71-0d5e8b2f4a10",
  "screens": 1,
  "truncated": false
}
```

样例：`fixtures/device-displayed.one-screen.json`

显示不出来时回 `page_error`，`message` 是给人看的原因。如果有 `PUT …/page` 正在等这份页面，Server 立刻把 `message` 放进它的返回的 `error` 字段。

```json
{
  "type": "page_error",
  "id": "3f2c8a1e-6b4d-4e2a-9c71-0d5e8b2f4a10",
  "message": "排版失败：HTML 解析出错"
}
```

样例：`fixtures/device-page-error.render-failed.json`

### 状态文字

`text` 最多 80 个字符，只能是一行，空字符串表示清除。

```json
{
  "type": "status",
  "text": "正在查三家印厂的报价"
}
```

样例：`fixtures/server-status.set.json`

### 截图

Server 生成一个 `request_id` 发给设备：

```json
{
  "type": "screenshot",
  "request_id": "7d0f3b2a-1c5e-4f88-a9d6-2e4b6c8a0f13"
}
```

样例：`fixtures/server-screenshot-request.basic.json`

设备把同一个 `request_id` 原样带回，`bytes` 是图片的字节数，紧跟着发一个二进制帧，内容是这么多字节的 PNG：

```json
{
  "type": "screenshot",
  "request_id": "7d0f3b2a-1c5e-4f88-a9d6-2e4b6c8a0f13",
  "bytes": 48213
}
```

样例：`fixtures/device-screenshot-reply.png.json`

### 操作

```json
{
  "type": "event",
  "page_id": "3f2c8a1e-6b4d-4e2a-9c71-0d5e8b2f4a10",
  "kind": "action",
  "action": "expand",
  "element": "btn-expand",
  "values": {
    "focus": "印厂排期",
    "draft": true
  },
  "system": null
}
```

样例：`fixtures/device-event.action.json`

- `kind`：`action` 表示点了带 `data-action` 的元素，`action` 字段是它的名字；`change` 表示开关、单选、勾选框的状态变了，`action` 为 `null`；`system` 表示点了一个要由电脑执行系统动作的元素（链接、`data-run`），`action` 为 `null`，动作写在 `system` 字段里，见下一节「系统动作」。
- `system`：只在 `kind` 为 `system` 时是一个对象，其余时候是 `null`。这个字段必填，`null` 也要写出来。
- `element`：被点的那个元素的 `id`；没有 `id` 就用它的 `data-name` 或 `name`；都没有就用标签名。
- `values`：这份页面上所有有名字的开关此刻的值。取值有四种：字符串（单选组里选中那一项的值）、字符串数组（一个名字对应多个选中的值；哪种写法会产生它，由设备程序和 `skill/` 部分定）、布尔（单个开关或勾选框）、`null`（单选组一项都没选）。
- `page_id`：用户操作的那份页面的 `id`。

页面里可点元素怎么写（`data-action`、`data-toggle` 等），见仓库 `skill/` 里的说明。这里只管它们在 `event` 里的样子。

四种取值都有的一条：

```json
{
  "type": "event",
  "page_id": "3f2c8a1e-6b4d-4e2a-9c71-0d5e8b2f4a10",
  "kind": "action",
  "action": "approve",
  "element": "btn-approve",
  "values": {
    "focus": "印厂排期",
    "region": null,
    "draft": true,
    "tags": [
      "印刷",
      "物流"
    ]
  },
  "system": null
}
```

样例：`fixtures/device-event.values-all-kinds.json`

开关变了：

```json
{
  "type": "event",
  "page_id": "3f2c8a1e-6b4d-4e2a-9c71-0d5e8b2f4a10",
  "kind": "change",
  "action": null,
  "element": "draft",
  "values": {
    "focus": "印厂排期",
    "draft": false
  },
  "system": null
}
```

样例：`fixtures/device-event.change-checkbox.json`

设备保留最近 10 份页面供回看。用户翻回一份旧页面再点，`page_id` 就是那份旧页面的 `id`，不是 Server 的当前页。这是合法的：Server 照常存下、转发，监听进程照常按 `page_id` 处理。

```json
{
  "type": "event",
  "page_id": "9a7e1c42-58f3-4b6d-8e20-c4d1f7a35b98",
  "kind": "action",
  "action": "open",
  "element": "btn-open",
  "values": {},
  "system": null
}
```

样例：`fixtures/device-event.old-page.json`

### 系统动作

有些元素点了之后不该把文字交给 agent，而是由电脑直接做一件事，比如用浏览器打开一个链接。这类操作的 `kind` 是 `system`，`system` 字段说明是哪种动作。第一版有两种：

| `system.type` | 页面里的写法 | 其余字段 | 电脑做什么 |
| --- | --- | --- | --- |
| `open` | `<a href="…">` | `href`：那个 `<a>` 的 `href` 属性的值，1 到 2000 个字符，不含控制字符 | 用默认浏览器打开这个链接 |
| `run` | 任意元素上的 `data-run="名字"` | `name`：`data-run` 的值，匹配 `^[a-z0-9-]{1,64}$` | 执行电脑上登记在这个名字下的命令 |

`element`、`values` 和别的操作一样照常带上；`action` 为 `null`。

`href` 和 `name` 都是 HTML 解析之后的属性值：字符引用已经解码（源文件里写 `&amp;`，这里是 `&`），不做 URL 规范化（不补全相对地址，不改大小写，不转义）。电脑按同样的规则从页面里取出链接来比对，两边必须逐字相同。

打开链接：

```json
{
  "type": "event",
  "page_id": "3f2c8a1e-6b4d-4e2a-9c71-0d5e8b2f4a10",
  "kind": "system",
  "action": null,
  "element": "link-quote",
  "values": {
    "draft": true
  },
  "system": {
    "type": "open",
    "href": "https://example.com/quotes/2026?vendor=a"
  }
}
```

样例：`fixtures/device-event.system-open.json`

执行登记过的命令：

```json
{
  "type": "event",
  "page_id": "3f2c8a1e-6b4d-4e2a-9c71-0d5e8b2f4a10",
  "kind": "system",
  "action": null,
  "element": "btn-build",
  "values": {},
  "system": {
    "type": "run",
    "name": "open-report"
  }
}
```

样例：`fixtures/device-event.system-run.json`

分工和安全规则：

- **设备只上报点了什么，执不执行、怎么执行由电脑决定。** 设备不打开链接、不执行任何东西，也不判断能不能执行。
- **电脑只执行两样东西**：推这页时页面里本来就有的链接，以及本机配置里登记过的命令（并且这个名字在页面里出现过）。链接只打开 `https` 的。其余一律丢弃，只写日志。这是因为 Server 没有登录，知道屏名的人可以冒充设备发任意操作；按这条规则，冒充者最多只能让电脑做「页面作者本来就放在页面上的事」。
- 系统动作不交给 agent，和 agent 窗口的状态无关。
- 设备对 `href` 和 `name` 不截断：超长、含控制字符、或 `name` 不符合格式的，设备不发这条操作（截断后的链接也对不上页面里的原文，发了也会被丢弃）。
- Server 只检查 `system` 的结构（`type` 是 `open` 且 `href` 是字符串，或 `type` 是 `run` 且 `name` 是字符串，没有别的字段），结构不对的整条忽略，和缺字段的操作一样；长度和格式不由 Server 检查，原样存下、转发。电脑使用前检查。
- 以后可以加别的 `type`（比如复制到剪贴板），现在没有。加的时候沿用上面的规则：设备只上报，电脑只执行页面里本来有的、或本机登记过的东西。不认识的 `type` 在 schema 里不合法，Server 忽略，电脑丢弃。

反例：`fixtures/invalid/device-event.system-unknown-type.json`（不认识的 `type`）、`device-event.system-with-action.json`（`system` 操作带了 `action`）、`device-event.run-name-uppercase.json`（`name` 不符合格式）、`device-event.missing-system.json`（缺 `system` 字段）、`device-event.action-with-system.json`（`action` 操作带了 `system` 对象）。

## Server 推给本地监听进程的消息

监听进程连 `GET /v1/screens/:screen/listen?after=<seq>`（WebSocket）。连上后，Server 先把 `seq > after` 的已有操作按顺序发一遍，再实时推送新的。同时连着几个监听进程，每个都收到。

```json
{
  "type": "event",
  "seq": 42,
  "time": "2026-11-26T02:10:33.120Z",
  "screen": "desk",
  "page_id": "3f2c8a1e-6b4d-4e2a-9c71-0d5e8b2f4a10",
  "kind": "action",
  "action": "expand",
  "element": "btn-expand",
  "values": {
    "focus": "印厂排期",
    "draft": true
  },
  "system": null
}
```

样例：`fixtures/listener-event.action.json`

- `seq`：从 1 开始，每块屏各自递增，由 Server 分配。
- `time`：Server 收到这条操作的时刻。
- `screen`：屏名。
- 其余字段和设备发来的 `event` 一样，原样转发。

Server 每块屏保留最近 200 条操作，更早的不再补发。

只有 `kind: "action"` 的操作需要送到 agent。`change` 也会推给监听进程，由它决定用不用；第一版不送给 agent，只更新它记着的值。`system` 由监听进程按「系统动作」一节的规则在电脑上执行或丢弃，不送给 agent。

```json
{
  "type": "event",
  "seq": 44,
  "time": "2026-11-26T02:11:05.002Z",
  "screen": "desk",
  "page_id": "3f2c8a1e-6b4d-4e2a-9c71-0d5e8b2f4a10",
  "kind": "system",
  "action": null,
  "element": "link-quote",
  "values": {
    "draft": true
  },
  "system": {
    "type": "open",
    "href": "https://example.com/quotes/2026?vendor=a"
  }
}
```

样例：`fixtures/listener-event.system-open.json`

## 时序

### 设备在线时推一页

1. CLI 发 `PUT …/page`（如 `fixtures/http-put-page-request.with-title.json`）。
2. Server 存为当前页，给设备发 `page`（`fixtures/server-page.with-title.json`）。
3. 设备显示好，回 `displayed`（`fixtures/device-displayed.one-screen.json`）。
4. `PUT` 返回 `displayed: true`（`fixtures/http-put-page-response.online-displayed.json`）。

设备 3 秒内没回执时，第 4 步返回 `displayed: false`（`fixtures/http-put-page-response.online-timeout.json`）。

### 设备不在线时推一页，之后设备连上

1. CLI 发 `PUT …/page`，Server 存为当前页，立刻返回 `device: "offline"`（`fixtures/http-put-page-response.offline.json`）。
2. 设备连上，发 `hello`，`page_id` 为 `null`（`fixtures/device-hello.first-connect.json`）或它上次显示的旧页面（`fixtures/device-hello.old-page.json`）。
3. Server 发 `page`，再发 `status`（空字符串也发）。
4. 设备回 `displayed`。这次没有人在等它，Server 记下即可。

如果 `hello` 里的 `page_id` 已经是当前页（`fixtures/device-hello.current-page.json`），第 3 步不发 `page`。

### 用户点了按钮

1. 设备发 `event`（`fixtures/device-event.action.json`）。
2. Server 分配 `seq`，存下，推给所有连着的监听进程（`fixtures/listener-event.action.json`）。

### 监听进程掉线重连

1. 监听进程重连时把上次处理到的 `seq` 作为 `after` 带上。
2. Server 先补发 `seq > after` 的操作（只在保留的最近 200 条里找），再实时推送新的。

## 限制

| 项目 | 上限 | 谁检查 |
| --- | --- | --- |
| 页面 HTML | 512 KB，即 524288 字节，按 UTF-8 编码后的字节数算 | Server，超过返回 413。schema 表达不了字节数，不检查这一项 |
| 页面标题 `title` | 100 个字符 | Server，超过返回 400 |
| 系统动作的 `href` | 2000 个字符，不含控制字符 | 设备（超出不发）、本地监听进程（不符合的丢弃） |
| 系统动作的 `name` | `^[a-z0-9-]{1,64}$` | 设备（不符合不发）、本地监听进程（不符合的丢弃） |
| 状态文字 | 80 个字符，只能是一行 | Server，超过或含控制字符返回 400 |
| 一份页面分成的屏数 | 8 屏，超出的截掉 | 设备，在 `displayed` 里说明 |
| Server 保留的操作 | 每块屏最近 200 条 | Server |
| 推页面时等设备回执 | 3 秒 | Server |
| 取截图时等设备 | 5 秒 | Server |
| 取操作时的 `wait` | 60 秒 | Server |

这份约定里说的「字符」都指 Unicode 码位，和 JSON Schema 的 `maxLength` 数法一样。各语言默认的长度不是这么数的：JavaScript 的 `length` 和 Qt 的 `QString::size()` 数的是 UTF-16 单元，Rust 的 `len()` 数的是字节，检查时要换成按码位数。

### 单行文字

`event` 里的 `action`、`element`，以及 `values` 的键和字符串值（包括数组里的每个字符串），都只能是一行文字：不含换行和其他控制字符（Unicode 类别 Cc），最长 200 个字符。这些文字最后会被输入到 agent 的窗口里，所以发送方和接收方都要遵守：

- 设备发出前截断到 200 个字符，并去掉控制字符。
- 本地监听进程使用前再检查一遍，不符合的整条丢弃。
- Server 不检查这一条，原样存下、转发。

反例在 `fixtures/invalid/` 里，例如 `device-event.action-with-newline.json`、`device-event.action-too-long.json`、`device-event.value-with-control-char.json`。

系统动作的 `href`、`name` 不按这一条截断，规则见「系统动作」一节。

状态文字也会显示在设备的状态条上，同样只能是一行，但它不经过「截断、去掉控制字符」这一步：Server 收到 `PUT …/status` 时就检查，含控制字符的返回 400（反例 `fixtures/invalid/http-put-status-request.text-with-newline.json`），所以设备收到的 `status` 一定是一行。

## 版本

协议版本号是整数 `1`。设备在 `hello` 的 `protocol` 字段里带上它，HTTP 路径以 `/v1` 开头。

// 黑盒集成脚本：自己起 wrangler dev，用真的 HTTP 和 WebSocket 扮演 CLI、设备和监听进程，逐个场景核对结果。
// 用法：bun run --cwd server e2e
import { expect } from "bun:test"
import { spawn } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

type Message = Record<string, unknown>

const serverDir = path.join(import.meta.dir, "..")
const fixture = (name: string): Message => require(path.join(serverDir, "..", "protocol", "fixtures", name))

const freePort = () => {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
  const port = listener.port
  listener.stop(true)
  return port
}

const port = freePort()
const base = `http://127.0.0.1:${port}`
const persist = await mkdtemp(path.join(tmpdir(), "rmscreen-e2e-"))
const log: string[] = []
const wrangler = spawn(
  path.join(serverDir, "node_modules", ".bin", "wrangler"),
  ["dev", "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(freePort()), "--persist-to", persist, "--show-interactive-dev-session=false"],
  { cwd: serverDir, detached: true, stdio: ["ignore", "pipe", "pipe"] },
)
wrangler.stdout.on("data", (chunk) => log.push(String(chunk)))
wrangler.stderr.on("data", (chunk) => log.push(String(chunk)))

const call = (urlPath: string, init?: RequestInit) => fetch(`${base}${urlPath}`, init)
const put = (urlPath: string, body: unknown) =>
  call(urlPath, { method: "PUT", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) })
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const timed = async <T>(work: Promise<T>) => {
  const started = Date.now()
  const value = await work
  return { value, ms: Date.now() - started }
}

// 一条 WebSocket 连接：received 按到达顺序累积文本消息，next(type) 等到下一条还没被取走的该类型消息。
const connect = async (urlPath: string) => {
  const socket = new WebSocket(`${base.replace("http", "ws")}${urlPath}`)
  const received: Message[] = []
  const taken = new Set<number>()
  const closed = new Promise<number>((resolve) => socket.addEventListener("close", (event) => resolve(event.code)))
  socket.addEventListener("message", (event) => {
    if (typeof event.data === "string") received.push(JSON.parse(event.data))
  })
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve)
    socket.addEventListener("error", reject)
  })
  return {
    socket,
    received,
    closed,
    send: (message: Message) => socket.send(JSON.stringify(message)),
    next: async (type: string, timeoutMs = 6000) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const index = received.findIndex((message, i) => message.type === type && !taken.has(i))
        if (index >= 0) {
          taken.add(index)
          return received[index]
        }
        await sleep(10)
      }
      throw new Error(`${timeoutMs} 毫秒内没收到 type=${type}，已收到：${JSON.stringify(received)}`)
    },
  }
}

const connectDevice = async (screen: string, pageId: string | null = null) => {
  const device = await connect(`/v1/screens/${screen}/device`)
  device.send({ ...fixture("device-hello.first-connect.json"), page_id: pageId })
  return device
}

const connectListener = (screen: string, after?: number) =>
  connect(`/v1/screens/${screen}/listen${after === undefined ? "" : `?after=${after}`}`)

const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/
// 样例里的监听进程消息，换成这次的序号、屏名，时间只核对格式
const listened = (name: string, seq: number, screen: string) => ({ ...fixture(name), seq, screen, time: expect.stringMatching(ISO_TIME) })
const withoutType = ({ type, ...rest }: Message) => rest

const ID_A ="3f2c8a1e-6b4d-4e2a-9c71-0d5e8b2f4a10"
const ID_B = "9a7e1c42-58f3-4b6d-8e20-c4d1f7a35b98"
const page = (id: string) => ({ id, html: `<h1>${id}</h1>` })

const scenarios: Record<string, () => Promise<void>> = {
  // Task 1：路由和屏的状态
  "新的屏：设备不在线，没有页面，没有操作": async () => {
    expect(await (await call("/v1/screens/fresh-1")).json()).toEqual({ device: "offline", page_id: null, last_seq: 0 })
  },
  "不合规的屏名和不存在的路径是 404": async () => {
    const paths = ["/v1/screens/Bad_Name", `/v1/screens/${"a".repeat(65)}`, "/v1/nothing", "/", "/v1/screens/ok-1/nothing"]
    expect(await Promise.all(paths.map(async (p) => [p, (await call(p)).status]))).toEqual(paths.map((p) => [p, 404]))
  },
  "不认识的方法是 405": async () => {
    expect((await call("/v1/screens/m-1", { method: "DELETE" })).status).toBe(405)
  },

  // Task 2：设备连接、推页面、状态文字
  "设备不在线时推页面：照收，立刻返回 offline": async () => {
    const { value: res, ms } = await timed(put("/v1/screens/d-offline/page", fixture("http-put-page-request.no-title.json")))
    expect(await res.json()).toEqual({ ...fixture("http-put-page-response.offline.json"), last_seq: 0 })
    expect(ms).toBeLessThan(1000)
    expect(await (await call("/v1/screens/d-offline")).json()).toEqual({ device: "offline", page_id: ID_A, last_seq: 0 })
  },
  "设备连上后自动拿到当前页，再拿到状态文字": async () => {
    await put("/v1/screens/d-late/page", fixture("http-put-page-request.with-title.json"))
    const device = await connectDevice("d-late", null)
    expect(await device.next("page")).toEqual(fixture("server-page.with-title.json"))
    expect(await device.next("status")).toEqual(fixture("server-status.clear.json"))
    expect((await (await call("/v1/screens/d-late")).json()).device).toBe("online")
  },
  "设备连上时显示的是旧页面：补发当前页，没有标题的 title 是 null": async () => {
    await put("/v1/screens/d-old/page", fixture("http-put-page-request.no-title.json"))
    const device = await connect("/v1/screens/d-old/device")
    device.send(fixture("device-hello.old-page.json"))
    expect(await device.next("page")).toEqual(fixture("server-page.no-title.json"))
  },
  "设备已经在显示当前页时重连：不重发页面，但补发状态文字": async () => {
    await put("/v1/screens/d-same/page", page(ID_A))
    await put("/v1/screens/d-same/status", fixture("http-put-status-request.set.json"))
    const device = await connect("/v1/screens/d-same/device")
    device.send(fixture("device-hello.current-page.json"))
    expect(await device.next("status")).toEqual(fixture("server-status.set.json"))
    await put("/v1/screens/d-same/status", { text: "x" })
    await device.next("status")
    expect(device.received.filter((m) => m.type === "page")).toEqual([])
  },
  "设备在线并回了 displayed：返回屏数和是否截断": async () => {
    const device = await connectDevice("d-online", null)
    const pending = put("/v1/screens/d-online/page", fixture("http-put-page-request.no-title.json"))
    await device.next("page")
    device.send(fixture("device-displayed.truncated.json"))
    expect(await (await pending).json()).toEqual({ id: ID_A, device: "online", displayed: true, screens: 8, truncated: true, error: null, last_seq: 0 })
  },
  "设备在线但 3 秒内没回（或回的是别的页面）：displayed 为 false": async () => {
    const device = await connectDevice("d-timeout", null)
    const pending = timed(put("/v1/screens/d-timeout/page", page(ID_B)))
    await device.next("page")
    device.send({ type: "displayed", id: ID_A, screens: 1, truncated: false })
    const { value: res, ms } = await pending
    expect(await res.json()).toEqual({ id: ID_B, device: "online", displayed: false, screens: null, truncated: null, error: null, last_seq: 0 })
    expect(ms).toBeGreaterThanOrEqual(2900)
    expect(ms).toBeLessThan(5000)
  },
  "设备回 page_error：不等满 3 秒，displayed 为 false，error 是设备给的原因": async () => {
    const device = await connectDevice("d-error", null)
    const pending = timed(put("/v1/screens/d-error/page", fixture("http-put-page-request.no-title.json")))
    await device.next("page")
    device.send(fixture("device-page-error.render-failed.json"))
    const { value: res, ms } = await pending
    expect(await res.json()).toEqual({ ...fixture("http-put-page-response.page-error.json"), last_seq: 0 })
    expect(ms).toBeLessThan(2000)
  },
  "新页面替换旧页面，并清掉状态文字": async () => {
    const device = await connectDevice("d-replace", null)
    await device.next("status")
    await put("/v1/screens/d-replace/status", { text: "正在整理…" })
    expect(await device.next("status")).toEqual({ type: "status", text: "正在整理…" })
    const pending = put("/v1/screens/d-replace/page", page(ID_B))
    expect(await device.next("status")).toEqual({ type: "status", text: "" })
    expect(await device.next("page")).toEqual({ type: "page", ...page(ID_B), title: null })
    device.send({ type: "displayed", id: ID_B, screens: 1, truncated: false })
    expect((await (await pending).json()).displayed).toBe(true)
    expect((await (await call("/v1/screens/d-replace")).json()).page_id).toBe(ID_B)
    device.socket.close()
    await device.closed
    const again = await connectDevice("d-replace", ID_B)
    expect(await again.next("status")).toEqual({ type: "status", text: "" })
  },
  "坏请求是 400 或 413，都不替换当前页": async () => {
    await put("/v1/screens/d-bad/page", page(ID_A))
    const bad = async (body: unknown) => {
      const res = await put("/v1/screens/d-bad/page", body)
      return { status: res.status, body: await res.json().catch(() => null) }
    }
    const badRequest = { status: 400, body: { error: "bad_request", message: expect.any(String) } }
    expect(await bad(fixture("invalid/http-put-page-request.id-not-uuid.json"))).toEqual(badRequest)
    expect(await bad("{not json")).toEqual(badRequest)
    expect(await bad({ id: ID_B })).toEqual(badRequest)
    expect(await bad({ ...page(ID_B), extra: 1 })).toEqual(badRequest)
    expect(await bad({ ...page(ID_B), title: null })).toEqual(badRequest)
    expect(await bad({ ...page(ID_B), title: "字".repeat(101) })).toEqual(badRequest)
    expect(await bad([page(ID_B)])).toEqual(badRequest)
    expect((await bad({ id: ID_B, html: `${"中".repeat(174762)}abc` })).status).toBe(413)
    expect((await (await call("/v1/screens/d-bad")).json()).page_id).toBe(ID_A)
  },
  "长度上限按 UTF-8 字节和 Unicode 码位算": async () => {
    expect((await put("/v1/screens/d-limit/page", { id: ID_A, html: `${"中".repeat(174762)}ab`, title: "😀".repeat(100) })).status).toBe(200)
    expect((await put("/v1/screens/d-limit/status", { text: "😀".repeat(80) })).status).toBe(200)
    expect((await put("/v1/screens/d-limit/status", { text: "字".repeat(81) })).status).toBe(400)
  },
  "状态文字：合法的下发给在线设备，不在线照存，重连后补发": async () => {
    expect(await (await put("/v1/screens/d-status/status", { text: "离线时的文字" })).json()).toEqual({ device: "offline" })
    const device = await connectDevice("d-status", null)
    expect(await device.next("status")).toEqual({ type: "status", text: "离线时的文字" })
    expect(await (await put("/v1/screens/d-status/status", fixture("http-put-status-request.set.json"))).json()).toEqual(fixture("http-put-status-response.online.json"))
    expect(await device.next("status")).toEqual(fixture("server-status.set.json"))
    expect((await put("/v1/screens/d-status/status", { text: "a".repeat(81) })).status).toBe(400)
    expect((await put("/v1/screens/d-status/status", {})).status).toBe(400)
    expect((await put("/v1/screens/d-status/status", "nope")).status).toBe(400)
    device.socket.close()
    await device.closed
    const again = await connectDevice("d-status", null)
    expect(await again.next("status")).toEqual(fixture("server-status.set.json"))
  },
  "状态文字只能是一行：含换行或控制字符是 400，不改动已存的文字": async () => {
    await put("/v1/screens/d-line/status", { text: "原来的文字" })
    const bad = await put("/v1/screens/d-line/status", fixture("invalid/http-put-status-request.text-with-newline.json"))
    expect({ status: bad.status, body: await bad.json() }).toEqual({ status: 400, body: { error: "bad_request", message: expect.any(String) } })
    expect((await put("/v1/screens/d-line/status", { text: "响铃\u0007" })).status).toBe(400)
    expect((await put("/v1/screens/d-line/status", { text: "制表\t符" })).status).toBe(400)
    const device = await connectDevice("d-line", null)
    expect(await device.next("status")).toEqual({ type: "status", text: "原来的文字" })
  },
  "设备重连：旧连接被关掉，新连接收页面，info 仍是 online": async () => {
    const first = await connectDevice("d-reconnect", null)
    const second = await connectDevice("d-reconnect", null)
    await first.closed
    expect((await (await call("/v1/screens/d-reconnect")).json()).device).toBe("online")
    const pending = put("/v1/screens/d-reconnect/page", page(ID_A))
    await second.next("page")
    second.send({ type: "displayed", id: ID_A, screens: 2, truncated: false })
    expect((await (await pending).json()).screens).toBe(2)
    second.socket.close()
    await second.closed
    await sleep(200)
    expect((await (await call("/v1/screens/d-reconnect")).json()).device).toBe("offline")
  },
  "设备发来乱七八糟的东西：忽略，不断开": async () => {
    const device = await connectDevice("d-garbage", null)
    await device.next("status")
    device.socket.send("not json")
    device.socket.send(new Uint8Array([1, 2, 3]))
    ;[[], null, 42, { type: "nope" }, { type: "displayed" }, { type: "hello" }, { type: "event", kind: "action" }].forEach((m) => device.socket.send(JSON.stringify(m)))
    await put("/v1/screens/d-garbage/status", { text: "还活着" })
    expect(await device.next("status")).toEqual({ type: "status", text: "还活着" })
    expect(await (await call("/v1/screens/d-garbage")).json()).toEqual({ device: "online", page_id: null, last_seq: 0 })
  },
  "设备路径不是 WebSocket 升级是 426": async () => {
    expect((await call("/v1/screens/d-plain/device")).status).toBe(426)
  },

  // Task 3：操作的存储、按序号取、实时推送
  "设备上报的操作变成带序号的事件": async () => {
    const device = await connectDevice("e-basic")
    device.send(fixture("device-event.action.json"))
    const { events, last_seq } = await (await call("/v1/screens/e-basic/events?wait=5")).json()
    expect(last_seq).toBe(1)
    expect(events).toEqual([withoutType(listened("listener-event.action.json", 1, "e-basic"))])
    expect((await (await call("/v1/screens/e-basic")).json()).last_seq).toBe(1)
  },
  "after 之后没有新操作：等满 wait 秒返回空": async () => {
    const { value: res, ms } = await timed(call("/v1/screens/e-empty/events?after=0&wait=1"))
    expect(await res.json()).toEqual({ ...fixture("http-events-response.empty.json"), last_seq: 0 })
    expect(ms).toBeGreaterThanOrEqual(950)
    const { value: now, ms: quick } = await timed(call("/v1/screens/e-empty/events"))
    expect(await now.json()).toEqual({ events: [], last_seq: 0 })
    expect(quick).toBeLessThan(900)
  },
  "挂着等的时候操作来了：立刻返回": async () => {
    const device = await connectDevice("e-wait")
    const pending = timed(call("/v1/screens/e-wait/events?after=0&wait=20"))
    await sleep(300)
    device.send(fixture("device-event.change-checkbox.json"))
    const { value: res, ms } = await pending
    expect(await res.json()).toEqual({ events: [withoutType(listened("listener-event.change.json", 1, "e-wait"))], last_seq: 1 })
    expect(ms).toBeLessThan(3000)
  },
  "挂着等的时候来的操作序号不超过 after：继续等": async () => {
    const device = await connectDevice("e-ahead")
    const early = timed(call("/v1/screens/e-ahead/events?after=2&wait=2"))
    await sleep(300)
    device.send(fixture("device-event.action.json"))
    const { value: res, ms } = await early
    expect(await res.json()).toEqual({ events: [], last_seq: 1 })
    expect(ms).toBeGreaterThanOrEqual(1900)
    const later = timed(call("/v1/screens/e-ahead/events?after=2&wait=20"))
    await sleep(300)
    device.send(fixture("device-event.action.json"))
    await sleep(300)
    device.send(fixture("device-event.change-checkbox.json"))
    const { value: woke, ms: quick } = await later
    expect(await woke.json()).toEqual({ events: [withoutType(listened("listener-event.change.json", 3, "e-ahead"))], last_seq: 3 })
    expect(quick).toBeLessThan(3000)
  },
  "监听进程实时收到操作，带 type: event": async () => {
    const device = await connectDevice("e-live")
    const listener = await connectListener("e-live")
    device.send(fixture("device-event.values-all-kinds.json"))
    expect(await listener.next("event")).toEqual(listened("listener-event.values-all-kinds.json", 1, "e-live"))
  },
  "两个监听进程都收到；带 after 重连的只补发没见过的": async () => {
    const device = await connectDevice("e-two")
    const [one, two] = [await connectListener("e-two"), await connectListener("e-two")]
    device.send(fixture("device-event.action.json"))
    device.send(fixture("device-event.change-checkbox.json"))
    const seqs = async (listener: Awaited<ReturnType<typeof connectListener>>, count: number) =>
      (await Promise.all(Array.from({ length: count }, () => listener.next("event")))).map((event) => event.seq)
    expect(await seqs(one, 2)).toEqual([1, 2])
    expect(await seqs(two, 2)).toEqual([1, 2])
    two.socket.close()
    const again = await connectListener("e-two", 1)
    device.send(fixture("device-event.old-page.json"))
    expect(await seqs(again, 2)).toEqual([2, 3])
    expect(await seqs(one, 1)).toEqual([3])
  },
  "没有监听进程连着时发生的操作，之后连上来能补到": async () => {
    const device = await connectDevice("e-late")
    device.send(fixture("device-event.action.json"))
    device.send(fixture("device-event.change-checkbox.json"))
    await call("/v1/screens/e-late/events?after=1&wait=5")
    const listener = await connectListener("e-late")
    expect([await listener.next("event"), await listener.next("event")]).toEqual([
      listened("listener-event.action.json", 1, "e-late"),
      listened("listener-event.change.json", 2, "e-late"),
    ])
  },
  "操作落在已经被换掉的页面上：照样记下，page_id 是旧的": async () => {
    await put("/v1/screens/e-old/page", page(ID_A))
    const device = await connectDevice("e-old", ID_A)
    device.send(fixture("device-event.old-page.json"))
    const { events } = await (await call("/v1/screens/e-old/events?wait=5")).json()
    expect(events).toEqual([withoutType(listened("listener-event.old-page.json", 1, "e-old"))])
  },
  "推页面返回的 last_seq 是送出那一刻的序号": async () => {
    const device = await connectDevice("e-seq")
    device.send(fixture("device-event.action.json"))
    device.send(fixture("device-event.action.json"))
    await call("/v1/screens/e-seq/events?after=1&wait=5")
    const pending = put("/v1/screens/e-seq/page", page(ID_B))
    await device.next("page")
    device.send({ type: "displayed", id: ID_B, screens: 1, truncated: false })
    expect(await (await pending).json()).toEqual({ id: ID_B, device: "online", displayed: true, screens: 1, truncated: false, error: null, last_seq: 2 })
  },
  "只保留最近 200 条": async () => {
    const device = await connectDevice("e-keep")
    Array.from({ length: 205 }).forEach(() => device.send(fixture("device-event.action.json")))
    await call("/v1/screens/e-keep/events?after=204&wait=10")
    const { events, last_seq } = await (await call("/v1/screens/e-keep/events?after=0")).json()
    expect(last_seq).toBe(205)
    expect(events.map((event: Message) => event.seq)).toEqual(Array.from({ length: 200 }, (_, i) => i + 6))
    const listener = await connectListener("e-keep", 0)
    expect((await listener.next("event")).seq).toBe(6)
  },
  "结构不对的 event 不产生操作，多余字段不转发": async () => {
    const device = await connectDevice("e-invalid")
    const good = fixture("device-event.action.json")
    const broken = [
      { ...good, values: undefined },
      { ...good, values: null },
      { ...good, values: ["a"] },
      { ...good, kind: "tap" },
      { ...good, action: 3 },
      { ...good, page_id: 7 },
      { ...good, element: null },
    ]
    broken.forEach((message) => device.send(message))
    device.send({ ...good, extra: "不该被转发" })
    const { events, last_seq } = await (await call("/v1/screens/e-invalid/events?wait=5")).json()
    expect({ events, last_seq }).toEqual({ events: [withoutType(listened("listener-event.action.json", 1, "e-invalid"))], last_seq: 1 })
    expect((await (await call("/v1/screens/e-invalid")).json()).device).toBe("online")
  },
  "内容不合单行规则的 event 照样存下并转发（Server 不检查内容）": async () => {
    const names = ["action-too-long", "action-with-newline", "change-with-action", "key-with-newline", "value-with-control-char"]
    const device = await connectDevice("e-content")
    const listener = await connectListener("e-content")
    names.forEach((name) => device.send(fixture(`invalid/device-event.${name}.json`)))
    const received = await Promise.all(names.map(() => listener.next("event")))
    expect(received).toEqual(
      names.map((name, i) => ({ ...fixture(`invalid/device-event.${name}.json`), seq: i + 1, screen: "e-content", time: expect.stringMatching(ISO_TIME) })),
    )
  },
  "两种系统动作（打开链接、执行登记的命令）照样存下并推给监听进程": async () => {
    const device = await connectDevice("e-system")
    const listener = await connectListener("e-system")
    device.send(fixture("device-event.system-open.json"))
    device.send(fixture("device-event.system-run.json"))
    expect([await listener.next("event"), await listener.next("event")]).toEqual([
      listened("listener-event.system-open.json", 1, "e-system"),
      listened("listener-event.system-run.json", 2, "e-system"),
    ])
    const { events } = await (await call("/v1/screens/e-system/events?after=1")).json()
    expect(events).toEqual([withoutType(listened("listener-event.system-run.json", 2, "e-system"))])
  },
  "system 字段缺失或结构不对的操作整条忽略": async () => {
    const device = await connectDevice("e-system-bad")
    const open = fixture("device-event.system-open.json")
    const { system: _system, ...withoutSystem } = open
    const broken = [
      fixture("invalid/device-event.system-unknown-type.json"),
      fixture("invalid/device-event.missing-system.json"),
      withoutSystem,
      { ...open, system: { type: "open" } },
      { ...open, system: { type: "open", href: 3 } },
      { ...open, system: { type: "run", href: "https://example.com" } },
      { ...open, system: { type: "open", href: "https://example.com", extra: 1 } },
      { ...open, system: "open" },
      { ...open, system: ["open"] },
    ]
    broken.forEach((message) => device.send(message))
    device.send(open)
    const { events, last_seq } = await (await call("/v1/screens/e-system-bad/events?wait=5")).json()
    expect({ events, last_seq }).toEqual({ events: [withoutType(listened("listener-event.system-open.json", 1, "e-system-bad"))], last_seq: 1 })
  },
  "after 和 wait 不是非负整数是 400": async () => {
    const paths = ["events?wait=abc", "events?wait=-1", "events?after=x", "events?after=1.5", "listen?after=x"]
    const statuses = await Promise.all(
      paths.map(async (p) => (await call(`/v1/screens/e-query/${p}`, { headers: p.startsWith("listen") ? { Upgrade: "websocket" } : {} })).status),
    )
    expect(statuses).toEqual(paths.map(() => 400))
  },

  // Task 4：截图
  "截图：设备回了就返回 PNG": async () => {
    const device = await connectDevice("s-shot")
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 255])
    const pending = call("/v1/screens/s-shot/screenshot")
    const request = await device.next("screenshot")
    expect(request).toEqual({ type: "screenshot", request_id: expect.any(String) })
    device.send({ ...fixture("device-screenshot-reply.png.json"), request_id: request.request_id, bytes: png.length })
    device.socket.send(png)
    const res = await pending
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("image/png")
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(png)
  },
  "截图：设备不在线立刻 504": async () => {
    const { value: res, ms } = await timed(call("/v1/screens/s-offline/screenshot"))
    expect(res.status).toBe(504)
    expect(ms).toBeLessThan(1000)
  },
  "截图：设备在线但 5 秒内没回是 504；回了别的 request_id 不算": async () => {
    const device = await connectDevice("s-timeout")
    const pending = timed(call("/v1/screens/s-timeout/screenshot"))
    await device.next("screenshot")
    device.send({ type: "screenshot", request_id: "someone-else", bytes: 1 })
    device.socket.send(new Uint8Array([1]))
    const { value: res, ms } = await pending
    expect(res.status).toBe(504)
    expect(ms).toBeGreaterThanOrEqual(4900)
    expect(ms).toBeLessThan(8000)
  },
}

const ready = async () => {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    const ok = await call("/v1/screens/ready-check").then((res) => res.ok, () => false)
    if (ok) return
    await sleep(250)
  }
  throw new Error(`wrangler dev 60 秒内没就绪：\n${log.join("")}`)
}

const results = await ready()
  .then(() =>
    Promise.all(
      Object.entries(scenarios).map(([name, run]) =>
        run().then(
          () => ({ name, error: null }),
          (error: unknown) => ({ name, error }),
        ),
      ),
    ),
  )
  .finally(async () => {
    if (wrangler.pid) process.kill(-wrangler.pid, "SIGTERM")
    await rm(persist, { recursive: true, force: true })
  })

results.forEach(({ name, error }) => console.log(error ? `✗ ${name}\n${String(error)}\n` : `✓ ${name}`))
const failed = results.filter((result) => result.error)
console.log(`\n${results.length - failed.length}/${results.length} 个场景通过`)
process.exit(failed.length ? 1 : 0)

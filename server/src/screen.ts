import { DurableObject } from "cloudflare:workers"

type Page = { id: string; html: string; title: string | null }
// 设备的回执：显示好了（屏数、是否截断）、显示不出来（原因），或 null（3 秒内没回）
type Shown = { screens: number; truncated: boolean } | { error: string } | null
type StoredEvent = {
  seq: number
  time: string
  screen: string
  page_id: string
  kind: "action" | "change" | "system"
  action: string | null
  element: string
  values: Record<string, unknown>
  system: SystemAction | null
}
// 系统动作（protocol/README.md 的「系统动作」）。这里只认结构，href 和 name 的长度、格式由监听进程检查
type SystemAction = { type: "open"; href: string } | { type: "run"; name: string }

const DISPLAYED_WAIT_MS = 3000
const KEEP_EVENTS = 200
const SCREENSHOT_WAIT_MS = 5000

// 等 register 交出去的 settle 被调用，最多等 ms 毫秒，超时得到 timeoutValue。
// 不管哪个先到，都清掉定时器并调用 register 返回的注销函数：留着的定时器会让实例一直不能休眠。
const waitFor = <T>(ms: number, timeoutValue: T, register: (settle: (value: T) => void) => () => void) =>
  new Promise<T>((resolve) => {
    const settle = (value: T) => {
      clearTimeout(timer)
      unregister()
      resolve(value)
    }
    const timer = setTimeout(() => settle(timeoutValue), ms)
    const unregister = register(settle)
  })

// 每块屏一个实例。当前页、状态文字和操作都在 SQLite 里，连接的身份在 WebSocket 的 tag 上，
// 所以实例休眠后被唤醒也能照常工作；内存里只有正在等的请求（等的时候实例不会休眠）。
export class Screen extends DurableObject<Env> {
  displayedWaiters = new Map<string, (shown: Shown) => void>()
  eventWaiters = new Set<() => void>()
  screenshotWaiters = new Map<string, (png: Uint8Array | null) => void>()
  // 设备回截图时先发一条 JSON 说明 request_id，紧跟一个二进制帧；记下下一个二进制帧属于哪个请求
  incomingScreenshot: string | null = null

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, body TEXT NOT NULL);
    `)
  }

  get page() {
    const row = this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'page'").toArray()[0]
    return row ? (JSON.parse(row.value) as Page) : null
  }

  get status() {
    return this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'status'").toArray()[0]?.value ?? ""
  }

  get lastSeq() {
    return this.ctx.storage.sql.exec<{ seq: number }>("SELECT COALESCE(MAX(seq), 0) AS seq FROM events").one().seq
  }

  // 已关掉、正在关的旧连接也可能还在 getWebSockets 里，只认开着的那条
  get device() {
    return this.ctx.getWebSockets("device").find((ws) => ws.readyState === WebSocket.OPEN)
  }

  info() {
    return { device: this.device ? "online" : "offline", page_id: this.page?.id ?? null, last_seq: this.lastSeq } as const
  }

  // 新页面替换旧页面，并清掉上一页的状态文字
  async putPage(page: Page) {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO meta (key, value) VALUES ('page', ?), ('status', '')",
      JSON.stringify(page),
    )
    const lastSeq = this.lastSeq
    const device = this.device
    if (!device) return { id: page.id, device: "offline", displayed: false, screens: null, truncated: null, error: null, last_seq: lastSeq } as const
    device.send(JSON.stringify({ type: "status", text: "" }))
    device.send(JSON.stringify({ type: "page", ...page }))
    const shown = await waitFor<Shown>(DISPLAYED_WAIT_MS, null, (settle) => {
      this.displayedWaiters.set(page.id, settle)
      // 同一个 id 被再推一次时，后来的会顶掉这一项；只删自己的
      return () => this.displayedWaiters.get(page.id) === settle && this.displayedWaiters.delete(page.id)
    })
    const displayed = shown !== null && "screens" in shown
    return {
      id: page.id,
      device: "online",
      displayed,
      screens: displayed ? shown.screens : null,
      truncated: displayed ? shown.truncated : null,
      error: shown !== null && "error" in shown ? shown.error : null,
      last_seq: lastSeq,
    } as const
  }

  putStatus(text: string) {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('status', ?)", text)
    const device = this.device
    device?.send(JSON.stringify({ type: "status", text }))
    return { device: device ? "online" : "offline" } as const
  }

  eventsAfter(after: number) {
    return this.ctx.storage.sql
      .exec<{ body: string }>("SELECT body FROM events WHERE seq > ? ORDER BY seq", after)
      .toArray()
      .map((row) => JSON.parse(row.body) as StoredEvent)
  }

  // 有 seq > after 的就立刻返回，没有就最多等 waitSeconds 秒
  async events(after: number, waitSeconds: number) {
    if (waitSeconds > 0 && this.lastSeq <= after) {
      await waitFor(waitSeconds * 1000, undefined, (settle) => {
        // 每来一条操作都会叫一次；只有出现了 seq > after 的才算等到
        const wake = () => this.lastSeq > after && settle(undefined)
        this.eventWaiters.add(wake)
        return () => this.eventWaiters.delete(wake)
      })
    }
    return { events: this.eventsAfter(after), last_seq: this.lastSeq }
  }

  // 设备不在线返回 null（不等）；在线但 5 秒内没回也是 null
  async screenshot() {
    const device = this.device
    if (!device) return null
    const requestId = crypto.randomUUID()
    device.send(JSON.stringify({ type: "screenshot", request_id: requestId }))
    return waitFor<Uint8Array | null>(SCREENSHOT_WAIT_MS, null, (settle) => {
      this.screenshotWaiters.set(requestId, settle)
      return () => this.screenshotWaiters.delete(requestId)
    })
  }

  // 设备（…/device）和监听进程（…/listen?after=）的 WebSocket 升级。路径、参数和升级头已经由 Worker 检查过。
  fetch(request: Request) {
    const url = new URL(request.url)
    const [, , , screen, role] = url.pathname.split("/")
    const [client, server] = Object.values(new WebSocketPair())
    if (role === "device") {
      // 一块屏同一时刻只有一个设备连接：新的进来，旧的关掉。
      // 已经关过、对方还没回应的（比如设备睡着了）停在 CLOSING，不再重复关
      this.ctx
        .getWebSockets("device")
        .filter((ws) => ws.readyState === WebSocket.OPEN)
        .forEach((ws) => ws.close(4000, "replaced by a new device connection"))
      this.ctx.acceptWebSocket(server, ["device"])
      // 屏名要写进操作的 screen 字段；放在连接上，实例休眠醒来后也找得回
      server.serializeAttachment({ screen })
    } else {
      this.ctx.acceptWebSocket(server, ["listener"])
      // 先按顺序补发 seq > after 的，之后的由 webSocketMessage 实时推
      this.eventsAfter(Number(url.searchParams.get("after") ?? 0)).forEach((event) => server.send(JSON.stringify({ type: "event", ...event })))
    }
    return new Response(null, { status: 101, webSocket: client })
  }

  // 设备发来的消息只看结构，不认识、不合规的一律忽略，不断开连接
  // 同步处理，不 await：设备的消息必须按到达顺序处理完一条再处理下一条（截图的 JSON 和紧跟的二进制帧就靠这个配对）
  webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    // 已被新连接替换、正在关的旧设备连接发来的消息也不理
    if (!this.ctx.getTags(ws).includes("device") || ws.readyState !== WebSocket.OPEN) return
    if (typeof data !== "string") {
      if (this.incomingScreenshot) this.screenshotWaiters.get(this.incomingScreenshot)?.(new Uint8Array(data))
      this.incomingScreenshot = null
      return
    }
    const message: unknown = (() => {
      try {
        return JSON.parse(data)
      } catch {
        return null
      }
    })()
    if (typeof message !== "object" || message === null || Array.isArray(message)) return
    const m = message as Record<string, unknown>

    if (m.type === "hello" && (typeof m.page_id === "string" || m.page_id === null)) {
      const page = this.page
      if (page && page.id !== m.page_id) ws.send(JSON.stringify({ type: "page", ...page }))
      ws.send(JSON.stringify({ type: "status", text: this.status }))
      return
    }
    if (m.type === "displayed" && typeof m.id === "string" && typeof m.screens === "number" && typeof m.truncated === "boolean") {
      this.displayedWaiters.get(m.id)?.({ screens: m.screens, truncated: m.truncated })
      return
    }
    if (m.type === "screenshot" && typeof m.request_id === "string") {
      this.incomingScreenshot = this.screenshotWaiters.has(m.request_id) ? m.request_id : null
      return
    }
    // 显示不出来：不用等满 3 秒，把原因交给正在等的 PUT
    if (m.type === "page_error" && typeof m.id === "string" && typeof m.message === "string") {
      this.displayedWaiters.get(m.id)?.({ error: m.message })
      return
    }
    // 操作只检查结构；内容（单行、长度）由设备和监听进程管，这里原样存下、转发
    const system = m.system as Record<string, unknown> | null | undefined
    const systemOk =
      system === null ||
      (typeof system === "object" &&
        !Array.isArray(system) &&
        Object.keys(system).length === 2 &&
        ((system.type === "open" && typeof system.href === "string") || (system.type === "run" && typeof system.name === "string")))
    if (
      m.type === "event" &&
      systemOk &&
      typeof m.page_id === "string" &&
      (m.kind === "action" || m.kind === "change" || m.kind === "system") &&
      (typeof m.action === "string" || m.action === null) &&
      typeof m.element === "string" &&
      typeof m.values === "object" &&
      m.values !== null &&
      !Array.isArray(m.values)
    ) {
      const seq = this.lastSeq + 1
      const event: StoredEvent = {
        seq,
        time: new Date().toISOString(),
        screen: (ws.deserializeAttachment() as { screen: string }).screen,
        page_id: m.page_id,
        kind: m.kind,
        action: m.action,
        element: m.element,
        values: m.values as Record<string, unknown>,
        system: system as SystemAction | null,
      }
      this.ctx.storage.sql.exec("INSERT INTO events (seq, body) VALUES (?, ?)", seq, JSON.stringify(event))
      this.ctx.storage.sql.exec("DELETE FROM events WHERE seq <= ?", seq - KEEP_EVENTS)
      const pushed = JSON.stringify({ type: "event", ...event })
      this.ctx.getWebSockets("listener").filter((listener) => listener.readyState === WebSocket.OPEN).forEach((listener) => listener.send(pushed))
      // 每个 wake 会把自己从集合里删掉，先拷一份再逐个叫醒
      ;[...this.eventWaiters].forEach((wake) => wake())
    }
  }
}

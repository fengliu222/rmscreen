// listen：连着 Server 收操作，按页面 id 找到推这页的 Rex 窗口，窗口里的 agent 停在输入处时输入一行文字；
// 不能输入的先放进 pending/，能重试的过后再试。wait：给不在 Rex 里的 agent 取操作。
import { appendFileSync, closeSync, mkdirSync, openSync } from "node:fs"
import { link, readdir, rename, unlink } from "node:fs/promises"
import path from "node:path"
import { CONTROL, chars, files, listenerPid, readConfig, RUN_NAME, type Config } from "./paths"
import type { Rex } from "./rex"
import { getInfo, listenUrl, type ScreenEvent } from "./server"
import { ensureListener, type Binding } from "./show"

// pending/<seq>.json 的内容。retry 为 true 的会在之后重试，其余的只是留着备查（或等 rmscreen wait 来取）。
type Pending = { event: ScreenEvent; title: string | null; block: string | null; line: string; reason: string; retry: boolean; queued_at: string }

// listener.json 的内容。alive_at 是后来加的，旧版本写的文件里没有
export type ListenerState = { seq: number; alive_at?: string | null }

export const NO_WINDOW = "没有绑定窗口"

// 按固定格式把一条操作写成一行。不是 action，或者有不可信的内容（控制字符、超过 200 个字符），返回 null。
export function lineFor(event: ScreenEvent, binding: Pick<Binding, "title">): string | null {
  if (event.kind !== "action" || event.action === null) return null
  const texts = [
    event.action,
    event.element,
    binding.title ?? "",
    ...Object.entries(event.values).flatMap(([key, value]) => [key, ...(typeof value === "string" ? [value] : Array.isArray(value) ? value : [])]),
  ]
  if (texts.some((text) => CONTROL.test(text) || chars(text) > 200)) return null
  const line = (values: string) => `[rmscreen] 用户在第二块屏上点了「${event.action}」。页面：${binding.title ?? "未命名"}（${event.page_id}）。当前选择：${values}`
  const full = line(JSON.stringify(event.values))
  return chars(full) > 600 ? line('{"…":"内容过长，已省略"}') : full
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// Server 推来的东西一律不可信：在这里检查一次结构，之后按 ScreenEvent 用
const asEvent = (data: unknown): ScreenEvent | null => {
  const message = (typeof data === "string" ? JSON.parse(data) : null) as Record<string, unknown> | null
  const values = message?.values
  const system = message?.system as Record<string, unknown> | null | undefined
  // system 只认两种结构；kind 为 system 时必须有，别的 kind 时必须是 null
  const systemOk =
    message?.kind === "system"
      ? typeof system === "object" &&
        system !== null &&
        Object.keys(system).length === 2 &&
        ((system.type === "open" && typeof system.href === "string") || (system.type === "run" && typeof system.name === "string"))
      : system === null
  const valid =
    message?.type === "event" &&
    systemOk &&
    Number.isInteger(message.seq) &&
    (message.seq as number) > 0 &&
    typeof message.time === "string" &&
    typeof message.screen === "string" &&
    typeof message.page_id === "string" &&
    UUID.test(message.page_id) &&
    (message.kind === "action" || message.kind === "change" || message.kind === "system") &&
    (typeof message.action === "string" || message.action === null) &&
    typeof message.element === "string" &&
    typeof values === "object" &&
    values !== null &&
    !Array.isArray(values) &&
    Object.values(values).every(
      (value) => value === null || typeof value === "string" || typeof value === "boolean" || (Array.isArray(value) && value.every((item) => typeof item === "string")),
    )
  if (!valid) return null
  const { type, ...event } = message
  return event as ScreenEvent
}

// 先写临时文件再改名：别的进程（rmscreen wait）不会读到写了一半的文件
const save = async (file: string, value: unknown) => {
  await Bun.write(`${file}.tmp`, JSON.stringify(value, null, 2) + "\n")
  await rename(`${file}.tmp`, file)
}

const log = (text: string) => {
  const line = `${new Date().toISOString()} ${text}\n`
  appendFileSync(files.log, line)
  process.stderr.write(line)
}

export async function runListener(
  config: Config,
  rex: Rex,
  signal: AbortSignal,
  { retryMs = 3000, retryLimitMs = 600_000, pingMs = 20_000, deadMs = 45_000 } = {},
) {
  mkdirSync(files.pending, { recursive: true })
  const pendingFile = (seq: number) => path.join(files.pending, `${seq}.json`)
  // listener.json：seq 是处理到的序号；alive_at 是最后一次确认连接是好的时间，rmscreen info 用它
  const file = Bun.file(files.listener)
  const saved: ListenerState | null = (await file.exists()) ? await file.json() : null
  let seq = saved?.seq ?? null
  let aliveAt = saved?.alive_at ?? null
  const saveSeq = (next: number) => {
    seq = next
    return save(files.listener, { seq, alive_at: aliveAt })
  }

  // 按 seq 的顺序把能重试的挂起操作逐个送出。同一个窗口前面的还送不出去时，后面的也等着，保证顺序。
  const flush = async () => {
    const names = await readdir(files.pending)
    const entries = (await Promise.all(names.filter((name) => name.endsWith(".json")).map((name) => Bun.file(path.join(files.pending, name)).json() as Promise<Pending>)))
      .filter((entry) => entry.retry && entry.block !== null)
      .sort((a, b) => a.event.seq - b.event.seq)
    const waiting = new Set<string>()
    for (const entry of entries) {
      const block = entry.block as string
      const file = pendingFile(entry.event.seq)
      if (waiting.has(block)) {
        if (entry.reason !== "窗口在忙") await save(file, { ...entry, reason: "窗口在忙" })
        continue
      }
      if (Date.now() - Date.parse(entry.queued_at) > retryLimitMs) {
        log(`操作 ${entry.event.seq}：${retryLimitMs / 1000} 秒内窗口一直不能输入，不再重试，留在 pending 里`)
        await save(file, { ...entry, reason: "窗口一直不能输入，已放弃", retry: false })
        continue
      }
      const state = await rex.state(block)
      if (state === "gone") {
        log(`操作 ${entry.event.seq}：窗口 ${block} 已经没了，不输入，留在 pending 里`)
        await save(file, { ...entry, reason: "窗口已关闭", retry: false })
      } else if (state === "busy") {
        waiting.add(block)
        if (entry.reason !== "窗口在忙") {
          log(`操作 ${entry.event.seq}：窗口 ${block} 里的 agent 不在输入处，先挂起，每 ${retryMs / 1000} 秒再看`)
          await save(file, { ...entry, reason: "窗口在忙" })
        }
      } else {
        // 先删再输入：宁可在崩溃时丢一条，也不往 agent 里重复输入
        await unlink(file)
        const sent = await rex.sendLine(block, entry.line)
        log(sent ? `操作 ${entry.event.seq}：已输入窗口 ${block}` : `操作 ${entry.event.seq}：往窗口 ${block} 输入失败，留在 pending 里`)
        if (!sent) await save(file, { ...entry, reason: "输入失败", retry: false })
      }
    }
  }

  const handle = async (data: unknown) => {
    const event = asEvent(data)
    if (event === null) return log(`丢弃：结构不对的消息 ${JSON.stringify(String(data).slice(0, 300))}`)
    if (seq !== null && event.seq <= seq) return
    if (event.kind === "system" && event.system !== null) {
      // 系统动作：不交给 agent，收到就处理。先记序号再执行：崩溃时宁可漏执行一次，也不重复执行
      await saveSeq(event.seq)
      const bindingFile = Bun.file(path.join(files.pages, `${event.page_id}.json`))
      const binding = (await bindingFile.exists()) ? ((await bindingFile.json()) as Binding) : null
      const what = JSON.stringify(event.system)
      if (binding === null) return log(`操作 ${event.seq}：丢弃系统动作 ${what}，找不到这份页面的绑定`)
      if (event.system.type === "open") {
        const href = event.system.href
        // 只打开推这页时页面里本来就有的 https 链接（用户定的：链接只允许 https）
        const allowed = chars(href) <= 2000 && !CONTROL.test(href) && binding.links.includes(href) && URL.canParse(href) && new URL(href).protocol === "https:"
        if (!allowed) return log(`操作 ${event.seq}：丢弃系统动作 ${what}，不是这页里的 https 链接`)
        // RMSCREEN_OPEN_CMD 只给测试用：换掉真的 open，免得弹出浏览器
        const out = openSync(files.log, "a")
        try {
          Bun.spawn([process.env.RMSCREEN_OPEN_CMD || "open", href], { stdin: "ignore", stdout: out, stderr: out })
        } finally {
          closeSync(out) // 监听进程常驻，启动失败时也要关掉
        }
        return log(`操作 ${event.seq}：打开链接 ${what}`)
      }
      const name = event.system.name
      // 命令每次现读配置，用户改了 commands 不用重启监听进程
      const commands = (await readConfig()).commands ?? {}
      // hasOwn：constructor 之类的名字符合格式，但不能取到继承来的东西
      const argv = Object.hasOwn(commands, name) ? commands[name] : undefined
      if (!RUN_NAME.test(name) || !binding.runs.includes(name) || argv === undefined) {
        return log(`操作 ${event.seq}：丢弃系统动作 ${what}，${argv === undefined ? "本机没有登记这个命令" : "这页里没有这个 data-run"}`)
      }
      // 按登记的参数数组启动，不经过 shell，不拼接任何来自操作的内容
      const out = openSync(files.log, "a")
      const proc = (() => {
        try {
          return Bun.spawn(argv, { cwd: binding.cwd, stdin: "ignore", stdout: out, stderr: out })
        } finally {
          closeSync(out) // 程序不存在、目录已删时 spawn 会抛错，也要关掉
        }
      })()
      return log(`操作 ${event.seq}：执行登记的命令 ${JSON.stringify(name)}（pid ${proc.pid}）`)
    }
    if (event.kind === "change") {
      log(`操作 ${event.seq}：开关变化（${JSON.stringify(event.element)}），不输入`)
      return saveSeq(event.seq)
    }
    const bindingFile = Bun.file(path.join(files.pages, `${event.page_id}.json`))
    const binding = (await bindingFile.exists()) ? ((await bindingFile.json()) as Binding) : null
    const line = lineFor(event, { title: binding?.title ?? null })
    if (line === null) {
      log(`操作 ${event.seq}：丢弃，内容不合规（含控制字符或超过 200 个字符）：${JSON.stringify(event.action)}`)
      return saveSeq(event.seq)
    }
    const reason = binding === null ? "找不到这份页面的绑定" : binding.block === null ? NO_WINDOW : "等待输入"
    const entry: Pending = { event, title: binding?.title ?? null, block: binding?.block ?? null, line, reason, retry: reason === "等待输入", queued_at: new Date().toISOString() }
    // 先落盘再推进序号：中途崩溃时这条会被重新收到，按同一个 seq 覆盖，不会丢
    await save(pendingFile(event.seq), entry)
    await saveSeq(event.seq)
    if (!entry.retry) log(`操作 ${event.seq}：${reason}，留在 pending 里`)
    return flush()
  }

  // 所有处理排成一条队，不会有两段同时查窗口或输入
  let work: Promise<unknown> = Promise.resolve()
  const enqueue = (task: () => Promise<unknown>) => {
    work = work.then(task).catch((error: unknown) => log(`处理出错：${error instanceof Error ? error.message : String(error)}`))
  }
  enqueue(flush) // 上次没送出去、还在重试期内的接着送
  const timer = setInterval(() => enqueue(flush), retryMs)

  await new Promise<void>((resolve) => {
    let delay = 1000
    let hangUp = () => {}
    const retry = () => {
      if (signal.aborted) return resolve()
      log(`和 Server 断开，${delay / 1000} 秒后重连`)
      setTimeout(connect, delay)
      delay = Math.min(delay * 2, 30_000)
    }
    const connect = async () => {
      if (signal.aborted) return resolve()
      // 第一次跑、还没有起点时，从 Server 上现在最后一条操作接着取，不重放更早的
      if (seq === null) {
        const info = await getInfo(config).catch(() => null)
        if (info === null) return retry()
        await saveSeq(info.last_seq)
      }
      // tsconfig 带了 DOM 库，全局 WebSocket 的类型是浏览器的；Bun 的客户端实际还有 ping()、terminate() 和 pong 事件
      const socket = new WebSocket(listenUrl(config, seq as number)) as unknown as Bun.WebSocket
      // 连接可能悄悄不通：TCP 还在，但什么都过不来，也不会有 close。所以每 pingMs 发一次协议层的 ping
      // （Cloudflare 的运行时自动回 pong，不唤醒休眠的 Durable Object），deadMs 内什么都没收到
      // （连上、pong、操作都算，从发起连接时算起）就认定不通，关掉重连。重连带的 after= 会补回这段时间的操作。
      // 每条连接只走一次 retry：超时和 close 谁先到谁算，后到的不管
      let current = true
      const end = () => {
        current = false
        clearTimeout(watchdog)
        clearInterval(pinger)
      }
      const dead = () => {
        log(`${deadMs / 1000} 秒没有收到 Server 的任何东西，认定连接不通，断开重连`)
        end()
        socket.terminate()
        retry()
      }
      let watchdog = setTimeout(dead, deadMs)
      const pinger = setInterval(() => socket.readyState === WebSocket.OPEN && socket.ping(), pingMs)
      // 收到任何东西：连接是好的，重新计时，记下时间给 rmscreen info 看
      const alive = (persist: boolean) => {
        if (!current) return
        clearTimeout(watchdog)
        watchdog = setTimeout(dead, deadMs)
        aliveAt = new Date().toISOString()
        // 和 saveSeq 排在同一条队里写，不会两处同时写 listener.json；操作的 saveSeq 本来就会带上时间
        if (persist) enqueue(() => save(files.listener, { seq, alive_at: aliveAt }))
      }
      socket.addEventListener("open", () => {
        if (!current) return
        delay = 1000
        log(`已连上 Server ${config.server}，从第 ${seq} 条之后接着取`)
        alive(true)
      })
      socket.addEventListener("pong", () => alive(true))
      socket.addEventListener("message", (message) => {
        if (!current) return
        alive(false)
        enqueue(() => handle(message.data))
      })
      socket.addEventListener("close", () => {
        if (!current) return
        end()
        retry()
      })
      hangUp = () => {
        end()
        socket.close()
      }
    }
    signal.addEventListener(
      "abort",
      () => {
        hangUp()
        resolve()
      },
      { once: true },
    )
    connect()
  })
  clearInterval(timer)
  await work
}

// rmscreen listen：同一个 RMSCREEN_HOME 只跑一个。pid 文件用独占方式创建，两个同时启动时只有一个拿到。
export async function listen(config: Config, rex: Rex) {
  mkdirSync(path.dirname(files.pid), { recursive: true })
  // 先把 pid 写进自己的临时文件，再硬链接成 listener.pid：link 是原子的，目标已存在就失败，
  // 别的进程不会看到一个还没写进 pid 的空文件
  const mine = `${files.pid}.${process.pid}`
  await Bun.write(mine, String(process.pid))
  const claim = async (): Promise<boolean> => {
    if (await link(mine, files.pid).then(() => true, () => false)) return true
    if ((await listenerPid()) !== null) return false
    await unlink(files.pid).catch(() => {})
    return claim()
  }
  const claimed = await claim()
  await unlink(mine)
  if (!claimed) {
    console.log(`监听进程已经在跑（pid ${await listenerPid()}），不再启动第二个`)
    return 0
  }
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.on("SIGTERM", stop)
  process.on("SIGINT", stop)
  log(`监听进程启动（pid ${process.pid}）`)
  // RMSCREEN_PING_MS、RMSCREEN_DEAD_MS 只给测试用：调小往返间隔和认定不通的时间，场景不用真等一分钟
  await runListener(config, rex, controller.signal, {
    pingMs: Number(process.env.RMSCREEN_PING_MS) || undefined,
    deadMs: Number(process.env.RMSCREEN_DEAD_MS) || undefined,
  })
  log("监听进程退出")
  await unlink(files.pid).catch(() => {})
  return 0
}

// rmscreen wait：取最早一条「没有绑定窗口」的操作，打印成一行 JSON 并删掉；超时退出码 2。
export async function wait(timeoutSeconds: number) {
  await readConfig() // 没有配置时直接报错，不白等
  await ensureListener()
  mkdirSync(files.pending, { recursive: true })
  const deadline = Date.now() + timeoutSeconds * 1000
  while (true) {
    const names = await readdir(files.pending)
    const entries = (await Promise.all(names.filter((name) => name.endsWith(".json")).map((name) => Bun.file(path.join(files.pending, name)).json() as Promise<Pending>)))
      .filter((entry) => entry.reason === NO_WINDOW)
      .sort((a, b) => a.event.seq - b.event.seq)
    for (const entry of entries) {
      // 两个 wait 同时取同一条时，只有删成功的那个打印
      const taken = await unlink(path.join(files.pending, `${entry.event.seq}.json`)).then(
        () => true,
        () => false,
      )
      if (taken) {
        // 不带 screen 字段：屏名不进任何输出
        const { screen, ...event } = entry.event
        console.log(JSON.stringify({ ...event, title: entry.title, line: entry.line }))
        return 0
      }
    }
    if (Date.now() >= deadline) {
      console.error(`${timeoutSeconds} 秒内没有新的操作`)
      return 2
    }
    await Bun.sleep(Math.min(1000, Math.max(0, deadline - Date.now())))
  }
}

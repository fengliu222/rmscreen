// 黑盒集成脚本：起真的 wrangler dev，编译出真的 rmscreen，用 server/scripts/fake-device.mjs 当设备，
// 用 Rex 新开的窗口当「agent 的窗口」，逐个场景核对结果。不写单元测试。
// 用法：bun run --cwd cli e2e
import { expect } from "bun:test"
import { spawn, type ChildProcess } from "node:child_process"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { connect, createServer, type AddressInfo, type Socket } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"

const cliDir = path.join(import.meta.dir, "..")
const repo = path.join(cliDir, "..")
const serverDir = path.join(repo, "server")
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (what: string, check: () => Promise<boolean> | boolean, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await sleep(100)
  }
  throw new Error(`${timeoutMs} 毫秒内没有等到：${what}`)
}

const freePort = () => {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
  const port = listener.port
  listener.stop(true)
  return port
}

// 运行中产生的临时目录、进程、Rex 窗口，结束时统一清理
const scratch = await mkdtemp(path.join(tmpdir(), "rmscreen-cli-e2e-"))
const temp = async (name: string) => mkdtemp(path.join(scratch, `${name}-`))
const children: ChildProcess[] = []
const homes: string[] = []
const windows: { block: string; window: string }[] = []
const outputs: string[] = [] // 所有命令的输出，最后核对里面没有屏名

// ---------- Server ----------
const port = freePort()
const base = `http://127.0.0.1:${port}`
const persist = await temp("persist")
const wranglerLog: string[] = []
let wrangler: ChildProcess | null = null
const startWrangler = () => {
  const started = spawn(
    path.join(serverDir, "node_modules", ".bin", "wrangler"),
    ["dev", "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(freePort()), "--persist-to", persist, "--show-interactive-dev-session=false"],
    { cwd: serverDir, detached: true, stdio: ["ignore", "pipe", "pipe"] },
  )
  started.stdout?.on("data", (chunk) => wranglerLog.push(String(chunk)))
  started.stderr?.on("data", (chunk) => wranglerLog.push(String(chunk)))
  wrangler = started
}
const stopWrangler = async () => {
  const running = wrangler
  if (running?.pid && running.exitCode === null) {
    const exited = new Promise((resolve) => running.once("exit", resolve))
    process.kill(-running.pid, "SIGTERM")
    await exited
  }
}
// 本机 8787 被别的程序占着，所以用随机端口，并确认答话的是我们的 Server
const serverReady = () =>
  until(
    "wrangler dev 就绪",
    () =>
      fetch(`${base}/v1/screens/probe`)
        .then((res) => res.json())
        .then((body: { last_seq?: unknown }) => typeof body.last_seq === "number")
        .catch(() => false),
    60_000,
  )

// ---------- 编译好的 rmscreen ----------
const binDir = await temp("bin")
const install = Bun.spawnSync(["sh", path.join(cliDir, "install.sh"), binDir], { stdout: "pipe", stderr: "pipe" })
if (install.exitCode !== 0) throw new Error(`install.sh 失败：${install.stderr}`)
const bin = path.join(binDir, "rmscreen")

// 子进程的环境：去掉本窗口的 REX_BLOCK，免得测试把字输进跑这个脚本的 agent 的窗口
const { REX_BLOCK: _ownBlock, ...cleanEnv } = process.env
// 「打开链接」换成往文件里记一行参数的小脚本，免得测试时弹出浏览器
const opened = path.join(scratch, "opened.txt")
const opener = path.join(binDir, "fake-open.sh")
await Bun.write(opened, "")
await Bun.write(opener, `#!/bin/sh\nprintf '%s\\n' "$1" >> "${opened}"\n`)
Bun.spawnSync(["chmod", "+x", opener])
cleanEnv.RMSCREEN_OPEN_CMD = opener
const openedLines = async () => (await Bun.file(opened).text()).split("\n").filter(Boolean)
const cli = async (home: string, args: string[], env: Record<string, string> = {}) => {
  const started = Date.now()
  const proc = Bun.spawn([bin, ...args], { env: { ...cleanEnv, RMSCREEN_HOME: home, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  // 读到 stdout 的结尾：如果后台启动的监听进程继承了它，这里会一直等，场景超时
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  outputs.push(stdout, stderr)
  return { exitCode, stdout, stderr, ms: Date.now() - started }
}
const newHome = async () => {
  const home = await temp("home")
  homes.push(home)
  return home
}
const readJson = async <T = Record<string, unknown>>(file: string): Promise<T> => Bun.file(file).json()
const screenOf = async (home: string) => (await readJson<{ screen: string }>(path.join(home, "config", "config.json"))).screen
const setupHome = async () => {
  const home = await newHome()
  const run = await cli(home, ["setup", base])
  if (run.exitCode !== 0) throw new Error(`setup 失败：${run.stderr}`)
  return home
}
const listOrEmpty = (dir: string) => readdir(dir).catch(() => [] as string[])
const pendingOf = async (home: string) =>
  Promise.all(
    (await listOrEmpty(path.join(home, "state", "pending"))).map((name) =>
      readJson<{ event: { seq: number; action: string }; reason: string; retry: boolean }>(path.join(home, "state", "pending", name)),
    ),
  )
const historyOf = async (home: string) =>
  (await Promise.all((await listOrEmpty(path.join(home, "history"))).map(async (day) => (await readdir(path.join(home, "history", day))).map((f) => path.join(home, "history", day, f))))).flat()
const logOf = (home: string) => Bun.file(path.join(home, "state", "listen.log")).text().catch(() => "")

// 前台跑一个监听进程；结束时按 pid 停掉
const startListener = async (home: string, flags: string[] = ["--assume-ready"], env: Record<string, string> = {}) => {
  const proc = spawn(bin, ["listen", ...flags], { env: { ...cleanEnv, RMSCREEN_HOME: home, ...env }, stdio: ["ignore", "ignore", "pipe"] })
  proc.stderr?.on("data", (chunk) => outputs.push(String(chunk)))
  children.push(proc)
  await until("监听进程连上 Server", async () => (await logOf(home)).split("\n").filter((l) => l.includes("已连上 Server")).length > 0 && proc.exitCode === null)
  return proc
}
const stopListener = async (proc: ChildProcess) => {
  const exited = new Promise((resolve) => (proc.exitCode !== null ? resolve(null) : proc.once("exit", resolve)))
  proc.kill("SIGTERM")
  await exited
}
const pidOf = async (home: string) => Number(await Bun.file(path.join(home, "state", "listener.pid")).text().catch(() => "0"))
const alive = (pid: number) => pid > 0 && Bun.spawnSync(["kill", "-0", String(pid)]).exitCode === 0

// ---------- 设备 ----------
// 照手工联调的办法跑 fake-device.mjs，往它的标准输入写 action 命令
const fakeDevice = async (screen: string) => {
  const proc = spawn("node", [path.join(serverDir, "scripts", "fake-device.mjs"), "--url", base.replace("http", "ws"), "--screen", screen], {
    stdio: ["pipe", "pipe", "pipe"],
  })
  children.push(proc)
  const lines: string[] = []
  proc.stdout?.on("data", (chunk) => lines.push(...String(chunk).split("\n").filter(Boolean)))
  proc.stderr?.on("data", (chunk) => lines.push(...String(chunk).split("\n").filter(Boolean)))
  await until("假设备连上", () => lines.some((l) => l.startsWith("已连上")))
  await until("假设备收到第一条状态文字", () => lines.some((l) => l.startsWith("状态文字")))
  return {
    lines,
    action: (text: string) => proc.stdin?.write(`action ${text}\n`),
    input: (line: string) => proc.stdin?.write(`${line}\n`),
    seen: (pattern: RegExp) => until(`假设备输出 ${pattern}`, () => lines.some((l) => pattern.test(l))),
    stop: async () => {
      const exited = new Promise((resolve) => (proc.exitCode !== null ? resolve(null) : proc.once("exit", resolve)))
      proc.kill("SIGTERM")
      await exited
    },
  }
}

// 需要发不合规内容、page_error 时，自己开一条设备连接。收到页面默认回 displayed。
const rawDevice = async (screen: string, onPage?: (page: { id: string }) => Record<string, unknown>) => {
  const socket = new WebSocket(`${base.replace("http", "ws")}/v1/screens/${screen}/device`)
  const send = (message: Record<string, unknown>) => socket.send(JSON.stringify(message))
  socket.addEventListener("message", (message) => {
    if (typeof message.data !== "string") return
    const data = JSON.parse(message.data)
    if (data.type === "page") send(onPage ? onPage(data) : { type: "displayed", id: data.id, screens: 1, truncated: false })
  })
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve)
    socket.addEventListener("error", reject)
  })
  send({ type: "hello", protocol: 1, width: 1404, height: 1872, page_id: null })
  return {
    event: (pageId: string, over: Record<string, unknown> = {}) =>
      send({ type: "event", page_id: pageId, kind: "action", action: "go", element: "btn-go", values: {}, system: null, ...over }),
    close: () => socket.close(),
  }
}

// ---------- 「agent 的窗口」 ----------
// Rex 里新开一个窗口，把输进来的东西逐字记到文件里。关掉回显、用非规范模式，
// 这样文件里每一行就是一次输入，长行也不会被终端的行长上限截掉。
// prelude 是先跑的一段 shell，用来像 agent 那样经 OSC 7501 向 Rex 报状态；$1 是一个标记文件的路径。
// 之后用 exec 换成 cat，进程号不变，所以 Rex 记下的「报状态的程序」就是之后前台的 cat。
const report = (state: string) => `printf '\\033]7501;state=${state}\\007'; `
const sink = async (prelude = "", { waitForCat = true } = {}) => {
  const dir = await temp("sink")
  const file = path.join(dir, "typed.txt")
  const flag = path.join(dir, "flag")
  await Bun.write(file, "")
  const made = Bun.spawnSync(
    ["rex", "window", "new", "rmscreen-e2e", "--focus=false", "--json", "--", "sh", "-c", `${prelude}stty -icanon -echo; exec cat > "$0"`, file, flag],
    { env: process.env, stdout: "pipe", stderr: "pipe" },
  )
  if (made.exitCode !== 0) throw new Error(`开 Rex 窗口失败：${made.stderr}`)
  const { window_id: window, block_ids: [block] } = JSON.parse(made.stdout.toString()) as { window_id: string; block_ids: string[] }
  windows.push({ block, window })
  const lines = async () => (await Bun.file(file).text()).split("\n").filter(Boolean)
  if (waitForCat) await until("接收窗口里的 cat 跑起来", () => Bun.spawnSync(["rex", "block", "call", "-s", block, "-b", block, "process"]).stdout.toString().includes('"cat"'))
  return {
    block,
    flag,
    lines,
    waitLines: async (count: number) => {
      await until(`接收窗口里有 ${count} 行`, async () => (await lines()).length >= count)
      return lines()
    },
    close: () => Bun.spawnSync(["rex", "window", "close", "-s", block, window]),
  }
}

const page = async (body: string, name = "page.html") => {
  const file = path.join(await temp("html"), name)
  await Bun.write(file, body)
  return file
}
const showJson = (stdout: string) => JSON.parse(stdout.split("\n")[0]) as { id: string; device: string; displayed: boolean; screens: number | null; truncated: boolean | null; error: string | null }
const lineOf = (action: string, title: string, id: string, values: string) => `[rmscreen] 用户在第二块屏上点了「${action}」。页面：${title}（${id}）。当前选择：${values}`

// ---------- 场景 ----------

// 用真的 rex 状态判断（不带 --assume-ready）的一套
const real = { home: "", listener: null as ChildProcess | null, device: null as Awaited<ReturnType<typeof rawDevice>> | null }
const realPage = async (title: string, block: string) =>
  showJson((await cli(real.home, ["show", await page(`<title>${title}</title>`)], { REX_BLOCK: block })).stdout).id

// 主场景用的一套：一个 home、一个 --assume-ready 的监听进程、一个假设备、一个接收窗口
const main = { home: "", screen: "", listener: null as ChildProcess | null, device: null as Awaited<ReturnType<typeof fakeDevice>> | null, sink: null as Awaited<ReturnType<typeof sink>> | null }

const scenarios: [string, () => Promise<void>][] = [
  // Task 1：setup 和 info
  [
    "setup 生成 24 位屏名并存下地址（去掉末尾的斜杠），输出里没有屏名",
    async () => {
      const home = await newHome()
      const run = await cli(home, ["setup", `${base}/`])
      const config = await readJson<{ server: string; screen: string }>(path.join(home, "config", "config.json"))
      expect(run.exitCode).toBe(0)
      expect(config.server).toBe(base)
      expect(config.screen).toMatch(/^[a-z0-9]{24}$/)
      expect(run.stdout + run.stderr).not.toContain(config.screen)
    },
  ],
  [
    "再次 setup 换地址，屏名不变",
    async () => {
      const home = await setupHome()
      const screen = await screenOf(home)
      const other = `http://localhost:${port}`
      expect((await cli(home, ["setup", other])).exitCode).toBe(0)
      expect(await readJson(path.join(home, "config", "config.json"))).toEqual({ server: other, screen })
    },
  ],
  [
    "Server 连不上：配置照存，退出码 1，提示里有地址",
    async () => {
      const home = await newHome()
      const dead = `http://127.0.0.1:${freePort()}`
      const run = await cli(home, ["setup", dead])
      expect(run.exitCode).toBe(1)
      expect(run.stderr).toContain(dead)
      expect((await readJson(path.join(home, "config", "config.json"))).server).toBe(dead)
    },
  ],
  [
    "没有配置时 info 提示先运行 setup，退出码 1",
    async () => {
      const run = await cli(await newHome(), ["info"])
      expect(run.exitCode).toBe(1)
      expect(run.stderr).toContain("rmscreen setup")
    },
  ],
  [
    "info 只显示屏名前 4 位，并说明设备和监听进程的状态",
    async () => {
      const home = await setupHome()
      const screen = await screenOf(home)
      const run = await cli(home, ["info"])
      expect(run.exitCode).toBe(0)
      expect(run.stdout).toContain(`${screen.slice(0, 4)}…`)
      expect(run.stdout).not.toContain(screen.slice(0, 5))
      expect(run.stdout).toContain("设备：不在线")
      expect(run.stdout).toContain("监听进程：没在跑")
    },
  ],

  // Task 2：show、status、screenshot（主场景：先起 --assume-ready 的监听进程，show 不会再起第二个）
  [
    "show 推页面、记绑定、存历史；标题取自 <title>",
    async () => {
      main.home = await setupHome()
      main.screen = await screenOf(main.home)
      main.listener = await startListener(main.home)
      main.device = await fakeDevice(main.screen)
      main.sink = await sink()
      const html = "<html><head><title>测试页</title></head><body><button data-action='go'>去</button></body></html>"
      const file = await page(html)
      const run = await cli(main.home, ["show", file], { REX_BLOCK: main.sink.block })
      expect(run.exitCode).toBe(0)
      const out = showJson(run.stdout)
      expect(out).toEqual({ id: expect.stringMatching(/^[0-9a-f-]{36}$/), device: "online", displayed: true, screens: 1, truncated: false, error: null })
      await main.device.seen(new RegExp(`页面 ${out.id}  标题 测试页  HTML ${Buffer.byteLength(html)} 字节`))
      expect(await readJson(path.join(main.home, "state", "pages", `${out.id}.json`))).toMatchObject({ id: out.id, title: "测试页", block: main.sink.block, file })
      const history = await historyOf(main.home)
      expect(history).toHaveLength(1)
      expect(path.basename(history[0])).toMatch(new RegExp(`^\\d{6}-${out.id.slice(0, 8)}\\.html$`))
      expect(await Bun.file(history[0]).text()).toBe(html)
      expect(await pidOf(main.home)).toBe(main.listener.pid ?? -1)
    },
  ],
  [
    "不在 Rex 里：绑定的 block 是 null，照常推送",
    async () => {
      const run = await cli(main.home, ["show", await page("<p>无窗口</p>")])
      const out = showJson(run.stdout)
      expect(out.displayed).toBe(true)
      expect((await readJson(path.join(main.home, "state", "pages", `${out.id}.json`))).block).toBeNull()
    },
  ],
  [
    "--title 盖过 HTML 里的 <title>；跨行的 <title> 合成一行",
    async () => {
      const a = showJson((await cli(main.home, ["show", await page("<title>原标题</title>"), "--title", "新标题"])).stdout)
      await main.device!.seen(new RegExp(`页面 ${a.id}  标题 新标题 `))
      const b = showJson((await cli(main.home, ["show", await page("<title>\n  第一行\n  第二行\n</title>")])).stdout)
      await main.device!.seen(new RegExp(`页面 ${b.id}  标题 第一行 第二行 `))
    },
  ],
  [
    "超过 512 KB：报错，不发请求",
    async () => {
      const before = (await (await fetch(`${base}/v1/screens/${main.screen}`)).json()).page_id
      const run = await cli(main.home, ["show", await page(`<p>${"中".repeat(174763)}</p>`)])
      expect(run.exitCode).toBe(1)
      expect(run.stderr).toContain("512 KB")
      expect((await (await fetch(`${base}/v1/screens/${main.screen}`)).json()).page_id).toBe(before)
    },
  ],
  [
    "Server 连不上（不应答）：10 秒内退出码 1，不留绑定，历史照留",
    async () => {
      const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
      const home = await newHome()
      await Bun.write(path.join(home, "config", "config.json"), JSON.stringify({ server: `http://127.0.0.1:${silent.port}`, screen: "e2esilentscreen0000000000" }))
      const run = await cli(home, ["show", await page("<p>x</p>")])
      silent.stop(true)
      expect(run.exitCode).toBe(1)
      expect(run.ms).toBeLessThan(11_000)
      expect(run.stderr).toContain(`http://127.0.0.1:${silent.port}`)
      expect(run.stderr).not.toContain("e2esilentscreen")
      expect(await listOrEmpty(path.join(home, "state", "pages"))).toEqual([])
      expect(await historyOf(home)).toHaveLength(1)
    },
  ],
  [
    "Server 拒绝连接：立刻退出码 1",
    async () => {
      const home = await newHome()
      await Bun.write(path.join(home, "config", "config.json"), JSON.stringify({ server: `http://127.0.0.1:${freePort()}`, screen: "e2erefused0000000000000" }))
      const run = await cli(home, ["show", await page("<p>x</p>")])
      expect(run.exitCode).toBe(1)
      expect(run.ms).toBeLessThan(5000)
      expect(await listOrEmpty(path.join(home, "state", "pages"))).toEqual([])
    },
  ],
  [
    "设备不在线：照常存到 Server，提示设备连上后显示",
    async () => {
      const home = await setupHome()
      const run = await cli(home, ["show", await page("<p>离线</p>")])
      expect(run.exitCode).toBe(0)
      expect(showJson(run.stdout)).toMatchObject({ device: "offline", displayed: false, screens: null })
      expect(run.stdout).toContain("设备连上后会显示")
      expect((await (await fetch(`${base}/v1/screens/${await screenOf(home)}`)).json()).page_id).toBe(showJson(run.stdout).id)
    },
  ],
  [
    "设备排不出这一页：打印设备给的原因，退出码 1",
    async () => {
      const home = await setupHome()
      const device = await rawDevice(await screenOf(home), (p) => ({ type: "page_error", id: p.id, message: "排版失败：测试" }))
      const run = await cli(home, ["show", await page("<p>坏页</p>")])
      device.close()
      expect(run.exitCode).toBe(1)
      expect(showJson(run.stdout)).toMatchObject({ displayed: false, error: "排版失败：测试" })
      expect(run.stdout).toContain("设备没能显示这一页：排版失败：测试")
    },
  ],
  [
    "show 会把监听进程带起来，并且不占住自己的输出",
    async () => {
      const home = await setupHome()
      const run = await cli(home, ["show", await page("<p>起监听</p>")])
      expect(run.exitCode).toBe(0)
      expect(run.ms).toBeLessThan(8000)
      await until("listener.pid 出现", async () => alive(await pidOf(home)))
      expect((await cli(home, ["info"])).stdout).toContain(`监听进程：在跑（pid ${await pidOf(home)}）`)
    },
  ],
  [
    "status 把文字发给设备；超过 80 个字符或带换行的报错不发",
    async () => {
      const ok = await cli(main.home, ["status", "正在查三家印厂的报价"])
      expect(ok.exitCode).toBe(0)
      await main.device!.seen(/^状态文字：正在查三家印厂的报价$/)
      const long = await cli(main.home, ["status", "字".repeat(81)])
      const multi = await cli(main.home, ["status", "a\nb"])
      expect([long.exitCode, multi.exitCode]).toEqual([1, 1])
      await cli(main.home, ["status", "最后一条"])
      await main.device!.seen(/^状态文字：最后一条$/)
      // 每推一页 Server 会清掉状态文字，所以只看非空的那几条
      expect(main.device!.lines.filter((l) => l.startsWith("状态文字：") && l !== "状态文字：(清除)")).toEqual(["状态文字：正在查三家印厂的报价", "状态文字：最后一条"])
    },
  ],
  [
    "screenshot 把 PNG 写到指定文件；设备不在线时报错退出码 1",
    async () => {
      const out = path.join(await temp("shot"), "screen.png")
      const run = await cli(main.home, ["screenshot", out])
      expect(run.exitCode).toBe(0)
      expect([...new Uint8Array(await Bun.file(out).arrayBuffer()).slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47])
      const offline = await cli(await setupHome(), ["screenshot", out + ".2"])
      expect(offline.exitCode).toBe(1)
      expect(offline.stderr).toContain("设备不在线")
    },
  ],

  // Task 3 和 4：操作经整条链路回到窗口
  [
    "窗口里的 agent 空闲：操作变成固定格式的一行输入进去",
    async () => {
      const id = showJson((await cli(main.home, ["show", await page("<title>说明书进度</title>")], { REX_BLOCK: main.sink!.block })).stdout).id
      main.device!.action('expand {"focus":"印厂排期","draft":true}')
      expect(await main.sink!.waitLines(1)).toEqual([lineOf("expand", "说明书进度", id, '{"focus":"印厂排期","draft":true}')])
    },
  ],
  [
    "没有标题写「未命名」",
    async () => {
      const id = showJson((await cli(main.home, ["show", await page("<p>无标题</p>")], { REX_BLOCK: main.sink!.block })).stdout).id
      main.device!.action('go {"x":true}')
      expect((await main.sink!.waitLines(2))[1]).toBe(lineOf("go", "未命名", id, '{"x":true}'))
    },
  ],
  [
    "字面的反斜杠、$()、反引号、引号原样到达",
    async () => {
      const id = showJson((await cli(main.home, ["show", await page("<title>转义</title>")], { REX_BLOCK: main.sink!.block })).stdout).id
      const values = { s: "\\n \\x1b $(id) `id` \"q\" 'q' %s" }
      main.device!.action(`go ${JSON.stringify(values)}`)
      expect((await main.sink!.waitLines(3))[2]).toBe(lineOf("go", "转义", id, JSON.stringify(values)))
    },
  ],
  [
    "整行超过 600 个字符：values 换成省略说明，仍是一行",
    async () => {
      const id = showJson((await cli(main.home, ["show", await page("<title>长</title>")], { REX_BLOCK: main.sink!.block })).stdout).id
      const values = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, "值".repeat(100)]))
      main.device!.action(`long ${JSON.stringify(values)}`)
      const line = (await main.sink!.waitLines(4))[3]
      expect(line).toBe(lineOf("long", "长", id, '{"…":"内容过长，已省略"}'))
      expect([...line].length).toBeLessThanOrEqual(600)
    },
  ],
  [
    "不合规的操作（换行、ESC、超长、控制字符）和 change：一个字都不输入，不进 pending，写了日志",
    async () => {
      // 假设备要让出连接，换成自己发不合规内容的设备连接
      await main.device!.stop()
      const device = await rawDevice(main.screen)
      const id = showJson((await cli(main.home, ["show", await page("<title>不可信</title>")], { REX_BLOCK: main.sink!.block })).stdout).id
      const before = { lines: (await main.sink!.lines()).length, pending: (await pendingOf(main.home)).length, log: (await logOf(main.home)).split("丢弃").length }
      const bad: Record<string, unknown>[] = [
        { action: "a\nrm -rf ~" },
        { action: "a\u001b[2J" },
        { action: "a".repeat(201) },
        { element: "x\r" },
        { values: { k: "v\nx" } },
        { values: { "k\t": "v" } },
        { values: { k: ["ok", "b\u0007"] } },
        { values: { k: "\u0085" } },
      ]
      bad.forEach((over) => device.event(id, over))
      device.event(id, { kind: "change", action: null, element: "draft", values: { draft: true } })
      device.event(id, { action: "sentinel" })
      const lines = await main.sink!.waitLines(before.lines + 1)
      expect(lines.slice(before.lines)).toEqual([lineOf("sentinel", "不可信", id, "{}")])
      expect((await pendingOf(main.home)).length).toBe(before.pending)
      expect((await logOf(main.home)).split("丢弃").length - before.log).toBe(bad.length)
      expect(await logOf(main.home)).toContain("开关变化")
      device.close()
    },
  ],
  [
    "窗口没了：不输入，留在 pending 里，不再重试",
    async () => {
      const gone = await sink()
      gone.close()
      const device = await rawDevice(main.screen)
      const id = showJson((await cli(main.home, ["show", await page("<p>关掉的窗口</p>")], { REX_BLOCK: gone.block })).stdout).id
      device.event(id, { action: "closed" })
      await until("pending 里有「窗口已关闭」", async () => (await pendingOf(main.home)).some((p) => p.event.action === "closed" && p.reason === "窗口已关闭" && !p.retry))
      expect(await gone.lines()).toEqual([])
      device.close()
    },
  ],
  [
    "没有绑定窗口：rmscreen wait 取到并删掉；再取就超时，退出码 2",
    async () => {
      const device = await rawDevice(main.screen)
      const id = showJson((await cli(main.home, ["show", await page("<title>无窗口</title>")])).stdout).id
      device.event(id, { action: "first", values: { a: "1" } })
      device.event(id, { action: "second" })
      const first = await cli(main.home, ["wait", "--timeout", "10"])
      expect(first.exitCode).toBe(0)
      expect(JSON.parse(first.stdout)).toMatchObject({ page_id: id, action: "first", values: { a: "1" }, title: "无窗口", line: lineOf("first", "无窗口", id, '{"a":"1"}') })
      expect(JSON.parse((await cli(main.home, ["wait", "--timeout", "10"])).stdout).action).toBe("second")
      const empty = await cli(main.home, ["wait", "--timeout", "1"])
      expect(empty.exitCode).toBe(2)
      expect((await pendingOf(main.home)).filter((p) => p.reason === "没有绑定窗口")).toEqual([])
      device.close()
    },
  ],
  [
    "第二个监听进程发现已有的在跑就退出，pid 文件不变",
    async () => {
      const run = await cli(main.home, ["listen", "--assume-ready"])
      expect(run.exitCode).toBe(0)
      expect(run.stdout).toContain("已经在跑")
      expect(await pidOf(main.home)).toBe(main.listener!.pid ?? -1)
    },
  ],
  [
    "监听进程重启：从上次的序号接着取，停着时发生的操作补送一次，之前的不重复",
    async () => {
      const device = await rawDevice(main.screen)
      const id = showJson((await cli(main.home, ["show", await page("<title>重启</title>")], { REX_BLOCK: main.sink!.block })).stdout).id
      const before = (await main.sink!.lines()).length
      await stopListener(main.listener!)
      expect(await Bun.file(path.join(main.home, "state", "listener.pid")).exists()).toBe(false)
      device.event(id, { action: "while-down" })
      await sleep(500)
      main.listener = await startListener(main.home)
      device.event(id, { action: "after-restart" })
      await main.sink!.waitLines(before + 2)
      await sleep(1500)
      expect((await main.sink!.lines()).slice(before)).toEqual([lineOf("while-down", "重启", id, "{}"), lineOf("after-restart", "重启", id, "{}")])
      device.close()
    },
  ],
  [
    "窗口不报状态（no-status）时不输入、先挂起；换成可输入后按顺序补送，不重复",
    async () => {
      const home = await setupHome()
      const box = await sink()
      const device = await rawDevice(await screenOf(home))
      // 不带 --assume-ready：走真的 rex 状态判断，跑 cat 的窗口从不上报状态，算作不能输入
      const strict = await startListener(home, [])
      const id = showJson((await cli(home, ["show", await page("<title>挂起</title>")], { REX_BLOCK: box.block })).stdout).id
      device.event(id, { action: "one" })
      device.event(id, { action: "two" })
      await until("两条都挂起", async () => (await pendingOf(home)).filter((p) => p.reason === "窗口在忙" && p.retry).length === 2).catch(async (error) => {
        throw new Error(`${error.message}\npending：${JSON.stringify(await pendingOf(home))}\n日志：${await logOf(home)}`)
      })
      await sleep(3500) // 至少重试过一轮
      expect(await box.lines()).toEqual([])
      await stopListener(strict)
      await startListener(home)
      expect(await box.waitLines(2)).toEqual([lineOf("one", "挂起", id, "{}"), lineOf("two", "挂起", id, "{}")])
      await sleep(4000) // 再过一轮重试，确认不重复
      expect(await box.lines()).toHaveLength(2)
      expect(await pendingOf(home)).toEqual([])
      device.close()
      box.close()
    },
  ],
  [
    "真的状态判断：agent 报了 idle、停在自己的输入处：输入进去",
    async () => {
      real.home = await setupHome()
      real.device = await rawDevice(await screenOf(real.home))
      real.listener = await startListener(real.home, [])
      const box = await sink(report("idle"))
      const id = await realPage("空闲", box.block)
      real.device.event(id, { action: "idle-ok" })
      expect(await box.waitLines(1)).toEqual([lineOf("idle-ok", "空闲", id, "{}")])
      box.close()
    },
  ],
  [
    "真的状态判断：agent 在干活（working）时挂起，变成 idle 后按顺序补送，不重复",
    async () => {
      const box = await sink(`${report("working")}while [ ! -f "$1" ]; do sleep 0.2; done; ${report("idle")}`, { waitForCat: false })
      const id = await realPage("忙", box.block)
      real.device!.event(id, { action: "busy-1" })
      real.device!.event(id, { action: "busy-2" })
      await until("两条都挂起", async () => (await pendingOf(real.home)).filter((p) => p.reason === "窗口在忙" && p.retry).length === 2)
      await sleep(3500) // 至少重试过一轮
      expect(await box.lines()).toEqual([])
      await Bun.write(box.flag, "")
      expect(await box.waitLines(2)).toEqual([lineOf("busy-1", "忙", id, "{}"), lineOf("busy-2", "忙", id, "{}")])
      await sleep(3500)
      expect(await box.lines()).toHaveLength(2)
      expect(await pendingOf(real.home)).toEqual([])
      box.close()
    },
  ],
  [
    "真的状态判断：agent 停在权限确认框上（blocked）：不输入",
    async () => {
      const box = await sink(report("blocked"))
      const id = await realPage("确认框", box.block)
      real.device!.event(id, { action: "blocked" })
      await until("挂起", async () => (await pendingOf(real.home)).some((p) => p.event.action === "blocked" && p.reason === "窗口在忙"))
      await sleep(3500)
      expect(await box.lines()).toEqual([])
      box.close()
    },
  ],
  [
    "真的状态判断：agent 已经退出、前台换成了别的程序（Rex 还留着它最后的 idle）：不输入",
    async () => {
      // set -m 让报状态的子进程成为单独的前台作业；它退出后前台回到 shell，再 exec 成 cat
      const box = await sink(`set -m; sh -c "${report("idle").replaceAll('"', '\\"')}sleep 0.3"; `)
      await sleep(500)
      const id = await realPage("已退出", box.block)
      real.device!.event(id, { action: "exited" })
      await until("挂起", async () => (await pendingOf(real.home)).some((p) => p.event.action === "exited" && p.reason === "窗口在忙"))
      await sleep(3500)
      expect(await box.lines()).toEqual([])
      box.close()
      await stopListener(real.listener!)
      real.device!.close()
    },
  ],
  [
    "同时启动 8 个监听进程：只剩一个在跑，一条操作只输入一次",
    async () => {
      const home = await setupHome()
      const procs = Array.from({ length: 8 }, () => {
        const proc = spawn(bin, ["listen", "--assume-ready"], { env: { ...cleanEnv, RMSCREEN_HOME: home }, stdio: ["ignore", "ignore", "ignore"] })
        children.push(proc)
        return proc
      })
      await sleep(3000)
      const running = procs.filter((proc) => proc.exitCode === null && proc.signalCode === null)
      expect(running.map((proc) => proc.pid)).toEqual([await pidOf(home)])
      const box = await sink()
      const device = await rawDevice(await screenOf(home))
      const id = showJson((await cli(home, ["show", await page("<title>并发</title>")], { REX_BLOCK: box.block })).stdout).id
      device.event(id, { action: "once" })
      await box.waitLines(1)
      await sleep(2000)
      expect(await box.lines()).toEqual([lineOf("once", "并发", id, "{}")])
      device.close()
      box.close()
    },
  ],
  [
    "status 传空字符串：清除状态文字；wait 没有配置时立刻报错",
    async () => {
      const home = await setupHome()
      const device = await fakeDevice(await screenOf(home))
      await cli(home, ["status", "要被清掉的"])
      await device.seen(/^状态文字：要被清掉的$/)
      expect((await cli(home, ["status", ""])).exitCode).toBe(0)
      await until("收到清除", () => device.lines.filter((l) => l === "状态文字：(清除)").length >= 2)
      await device.stop()
      const run = await cli(await newHome(), ["wait", "--timeout", "30"])
      expect(run.exitCode).toBe(1)
      expect(run.ms).toBeLessThan(3000)
      expect(run.stderr).toContain("rmscreen setup")
    },
  ],
  [
    "系统动作：点页面里的 https 链接，用浏览器打开（链接里的 &amp; 按 HTML 解码后对得上）；不输入到 agent 窗口",
    async () => {
      const home = await setupHome()
      const box = await sink()
      await startListener(home)
      const device = await fakeDevice(await screenOf(home))
      const html = `<title>链接</title><a href="https://example.com/q?a=1&amp;b=%E4%B8%AD">报价</a>`
      const id = showJson((await cli(home, ["show", await page(html)], { REX_BLOCK: box.block })).stdout).id
      expect((await readJson<{ links: string[] }>(path.join(home, "state", "pages", `${id}.json`))).links).toEqual(["https://example.com/q?a=1&b=%E4%B8%AD"])
      const before = (await openedLines()).length
      device.input("open https://example.com/q?a=1&b=%E4%B8%AD")
      await until("打开了链接", async () => (await openedLines()).length > before)
      expect((await openedLines()).slice(before)).toEqual(["https://example.com/q?a=1&b=%E4%B8%AD"])
      await sleep(1000)
      expect(await box.lines()).toEqual([])
      await device.stop()
      box.close()
    },
  ],
  [
    "系统动作：页面里没有的链接、http/javascript/file 链接、查不到绑定的页面，一律不打开",
    async () => {
      const home = await setupHome()
      await startListener(home)
      const device = await rawDevice(await screenOf(home))
      const html = `<a href="http://example.com/plain">http</a><a href="javascript:alert(1)">js</a><a href="file:///etc/passwd">file</a><a href="https://example.com/ok">ok</a>`
      const id = showJson((await cli(home, ["show", await page(html)])).stdout).id
      const open = (pageId: string, href: string) =>
        device.event(pageId, { kind: "system", action: null, element: "a", values: {}, system: { type: "open", href } })
      const before = (await openedLines()).length
      ;["http://example.com/plain", "javascript:alert(1)", "file:///etc/passwd", "https://example.com/not-on-page", "https://example.com/ok\n"].forEach((href) => open(id, href))
      open("9a7e1c42-58f3-4b6d-8e20-c4d1f7a35b98", "https://example.com/ok")
      open(id, "https://example.com/ok")
      await until("打开了最后那个合规的链接", async () => (await openedLines()).length > before)
      await sleep(1000)
      expect((await openedLines()).slice(before)).toEqual(["https://example.com/ok"])
      expect((await logOf(home)).split("丢弃系统动作").length - 1).toBe(6)
      device.close()
    },
  ],
  [
    "系统动作：data-run 只执行登记过、并且页面里有的命令；info 列出登记的名字",
    async () => {
      const home = await setupHome()
      const marks = await temp("marks")
      const mark = (name: string) => path.join(marks, name)
      const config = await readJson(path.join(home, "config", "config.json"))
      await Bun.write(
        path.join(home, "config", "config.json"),
        JSON.stringify({ ...config, commands: { "touch-ok": ["touch", mark("ok")], "not-on-page": ["touch", mark("not-on-page")], "rel-cwd": ["touch", "made-in-cwd"] } }),
      )
      expect((await cli(home, ["info"])).stdout).toContain("登记的命令：touch-ok、not-on-page、rel-cwd")
      await startListener(home)
      const device = await fakeDevice(await screenOf(home))
      const html = `<button data-run="unregistered">a</button><button data-run="rel-cwd">b</button><button data-run="touch-ok">c</button>`
      const cwd = await temp("cwd")
      const show = Bun.spawn([bin, "show", await page(html)], { cwd, env: { ...cleanEnv, RMSCREEN_HOME: home }, stdout: "pipe", stderr: "pipe" })
      outputs.push(await new Response(show.stdout).text(), await new Response(show.stderr).text())
      expect(await show.exited).toBe(0)
      ;["unregistered", "not-on-page", "rel-cwd", "touch-ok"].forEach((name) => device.input(`run ${name}`))
      await until("登记过且页面里有的命令执行了", async () => (await Bun.file(mark("ok")).exists()) && (await Bun.file(path.join(cwd, "made-in-cwd")).exists()))
      await sleep(1000)
      expect(await Bun.file(mark("not-on-page")).exists()).toBe(false)
      expect((await logOf(home)).split("丢弃系统动作").length - 1).toBe(2)
      await device.stop()
    },
  ],
  [
    "show 先检查页面里会被上报的属性：换行、编码过的控制字符、超长、不合格式的 data-run 都报错不推送",
    async () => {
      const home = await setupHome()
      const bad = [
        `<button data-action="a&#10;b">x</button>`,
        `<button data-action="a\nb">x</button>`,
        `<input type="checkbox" name="k&#9;">`,
        `<div data-toggle data-name="x" data-value="${"值".repeat(201)}">x</div>`,
        `<button id="btn&#x1b;[2J" data-action="go">x</button>`,
        `<button data-run="Bad Name">x</button>`,
        `<a href="https://example.com/&#7;">x</a>`,
        `<button data-action="a&#10b">x</button>`,
        // 拿不准浏览器会解码成什么的字符引用：控制字符的具名写法、不带分号的数字引用、不在常见几个里的具名引用
        `<button data-action="a&NewLine;b">x</button>`,
        `<input type="radio" name="a&Tab;b" value="1">`,
        `<button data-action="a&#x85;b">x</button>`,
        `<a href="https&colon;//example.com/">x</a>`,
        `<a href="https://example.com/?a&copy">x</a>`,
      ]
      const runs = await Promise.all(bad.map(async (html) => cli(home, ["show", await page(html)])))
      expect(runs.map((run) => run.exitCode)).toEqual(bad.map(() => 1))
      runs.forEach((run) => expect(run.stderr).toContain("没有推送"))
      expect(await listOrEmpty(path.join(home, "state", "pages"))).toEqual([])
      expect((await (await fetch(`${base}/v1/screens/${await screenOf(home)}`)).json()).page_id).toBeNull()
      expect(runs.slice(8).map((run) => run.stderr.includes("拿不准"))).toEqual(bad.slice(8).map(() => true))
      // 拿得准的写法照常推送，链接按 HTML 规则解码后存进绑定：&amp; 解码，后面紧跟 = 的 &名字 原样保留
      const fine = await cli(home, ["show", await page(`<a href="https://example.com/?a=1&b=2&copy=3&amp;d=&#52;">x</a>`)])
      expect(fine.exitCode).toBe(0)
      expect((await readJson<{ links: string[] }>(path.join(home, "state", "pages", `${showJson(fine.stdout).id}.json`))).links).toEqual(["https://example.com/?a=1&b=2&copy=3&d=4"])
      // 不可点的元素上的长 id 不管；非 https 链接、没登记的 data-run 只提醒，照常推送
      const ok = await cli(home, ["show", await page(`<div id="${"i".repeat(300)}"></div><a href="http://example.com">h</a><button data-run="nope">n</button>`)])
      expect(ok.exitCode).toBe(0)
      expect(ok.stderr).toContain("不是 https，点了不会打开")
      expect(ok.stderr).toContain(`data-run="nope" 在本机没有登记命令`)
    },
  ],
  [
    "setup 遇到写坏的 config.json：报错退出，不覆盖文件、不换屏名",
    async () => {
      const home = await setupHome()
      const file = path.join(home, "config", "config.json")
      const broken = (await Bun.file(file).text()).replace(/\}\s*$/, ', "commands": { "Bad Name": "x" } }')
      await Bun.write(file, broken)
      const run = await cli(home, ["setup", base])
      expect(run.exitCode).toBe(1)
      expect(run.stderr).toContain("commands 格式不对")
      expect(await Bun.file(file).text()).toBe(broken)
      await Bun.write(file, "{ not json")
      const syntax = await cli(home, ["setup", base])
      expect(syntax.exitCode).toBe(1)
      expect(syntax.stderr).toContain("不是合法的 JSON")
      expect(await Bun.file(file).text()).toBe("{ not json")
    },
  ],
  [
    "第一次启动的监听进程不重放 Server 上已有的旧操作",
    async () => {
      const device = await rawDevice(main.screen)
      device.event("3f2c8a1e-6b4d-4e2a-9c71-0d5e8b2f4a10", { action: "old" })
      await sleep(500)
      const home = await newHome()
      await Bun.write(path.join(home, "config", "config.json"), JSON.stringify({ server: base, screen: main.screen }))
      const listener = await startListener(home)
      device.event("3f2c8a1e-6b4d-4e2a-9c71-0d5e8b2f4a10", { action: "new" })
      await until("新操作进了 pending", async () => (await pendingOf(home)).length > 0)
      await sleep(500)
      expect((await pendingOf(home)).map((p) => [p.event.action, p.reason])).toEqual([["new", "找不到这份页面的绑定"]])
      await stopListener(listener)
      device.close()
    },
  ],
  [
    "setup 换了 Server：停掉旧的监听进程，清掉记的序号",
    async () => {
      const home = await setupHome()
      await cli(home, ["show", await page("<p>换地址</p>")])
      await until("监听进程起来", async () => alive(await pidOf(home)))
      const pid = await pidOf(home)
      await cli(home, ["setup", `http://localhost:${port}`])
      await until("旧监听进程退出", () => !alive(pid))
      expect(await Bun.file(path.join(home, "state", "listener.json")).exists()).toBe(false)
    },
  ],
  [
    "Server 断开后监听进程自动重连，之后的操作照常送到",
    async () => {
      const connections = async () => (await logOf(main.home)).split("已连上 Server").length
      const before = await connections()
      await stopWrangler()
      await until("监听进程发现断开", async () => (await logOf(main.home)).includes("后重连"))
      startWrangler()
      await serverReady()
      await until("监听进程重新连上", async () => (await connections()) > before, 40_000)
      const device = await rawDevice(main.screen)
      const id = showJson((await cli(main.home, ["show", await page("<title>重连</title>")], { REX_BLOCK: main.sink!.block })).stdout).id
      const typed = (await main.sink!.lines()).length
      device.event(id, { action: "reconnected" })
      expect((await main.sink!.waitLines(typed + 1)).slice(typed)).toEqual([lineOf("reconnected", "重连", id, "{}")])
      device.close()
    },
  ],
  [
    "连接悄悄不通（不关闭）：监听进程自己发现并重连，补回漏掉的操作，只输入一次；不通时 info 说出来",
    async () => {
      // 监听进程经这个转发连 Server。cut 之后，已有的连接和新连进来的都不再转发任何数据，但两头都不关（不发 FIN、不发 RST）；
      // 恢复之后新连进来的照常转发，cut 时就有的那些一直是死的
      let cut = false
      const live = new Set<Socket>()
      const relay = createServer((client) => {
        const upstream = connect(port, "127.0.0.1")
        ;[client, upstream].forEach((socket) => {
          socket.on("error", () => {})
          live.add(socket)
        })
        if (cut) return [client, upstream].forEach((socket) => socket.pause())
        client.pipe(upstream)
        upstream.pipe(client)
      })
      await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve))
      const via = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`
      const home = await newHome()
      expect((await cli(home, ["setup", via])).exitCode).toBe(0)
      const box = await sink()
      const device = await rawDevice(await screenOf(home))
      // 往返间隔、认定不通的时间、info 认为「太久没连上」的阈值都调小，默认是 20、45、60 秒
      const timing = { RMSCREEN_PING_MS: "500", RMSCREEN_DEAD_MS: "1500", RMSCREEN_STALE_MS: "3000" }
      const listener = await startListener(home, ["--assume-ready"], timing)
      const id = showJson((await cli(home, ["show", await page("<title>不通</title>")], { REX_BLOCK: box.block })).stdout).id
      device.event(id, { action: "before-cut" })
      expect(await box.waitLines(1)).toEqual([lineOf("before-cut", "不通", id, "{}")])
      // 闲着的几轮往返：不写日志，也不会被误认为不通（「已输入窗口」写在输入之后，先等它写完再取快照）
      await until("监听进程写下已输入", async () => (await logOf(home)).includes("已输入窗口"))
      const idleLog = await logOf(home)
      await sleep(2500)
      expect(await logOf(home)).toBe(idleLog)

      cut = true
      live.forEach((socket) => {
        socket.unpipe()
        socket.pause()
      })
      device.event(id, { action: "while-cut" })
      await until("监听进程写下「连接不通」并断开重连", async () => (await logOf(home)).includes("认定连接不通"), 3000)
      // 超过阈值没连上：info 不再只说「在跑」。info 自己连 Server 也走这个转发，会等满 10 秒，只看监听进程那一行
      await sleep(3500)
      expect((await cli(home, ["info"], timing)).stdout).toMatch(new RegExp(`监听进程：在跑（pid ${listener.pid}），但已经 \\d+ 秒没连上 Server`))
      expect(await box.lines()).toHaveLength(1)

      cut = false
      // 重连的等待时间翻倍增长，不通的这段时间里已经涨到 8 秒左右
      await until("断开期间的操作补送到窗口", async () => (await box.lines()).length >= 2, 30_000)
      await sleep(1500)
      expect(await box.lines()).toEqual([lineOf("before-cut", "不通", id, "{}"), lineOf("while-cut", "不通", id, "{}")])
      device.event(id, { action: "after-cut" })
      await box.waitLines(3)
      await sleep(1000)
      expect(await box.lines()).toEqual([lineOf("before-cut", "不通", id, "{}"), lineOf("while-cut", "不通", id, "{}"), lineOf("after-cut", "不通", id, "{}")])
      expect((await cli(home, ["info"], timing)).stdout).toContain(`监听进程：在跑（pid ${listener.pid}）\n`)
      expect(await logOf(home)).not.toContain("丢弃")
      // 一直只有一条监听连接：起始连上一次，恢复后连上一次（窗口里只输入一次不能说明这点，handle 按序号去重）
      expect((await logOf(home)).split("已连上 Server").length - 1).toBe(2)

      await stopListener(listener)
      device.close()
      box.close()
      relay.close()
      live.forEach((socket) => socket.destroy())
    },
  ],
  [
    "监听进程从启动起一直没连上过 Server：超过阈值后 info 也说出来",
    async () => {
      const home = await newHome()
      await Bun.write(path.join(home, "config", "config.json"), JSON.stringify({ server: `http://127.0.0.1:${freePort()}`, screen: "e2eneverconnected0000000" }))
      const proc = spawn(bin, ["listen", "--assume-ready"], { env: { ...cleanEnv, RMSCREEN_HOME: home }, stdio: ["ignore", "ignore", "pipe"] })
      proc.stderr?.on("data", (chunk) => outputs.push(String(chunk)))
      children.push(proc)
      await until("监听进程起来", async () => alive(await pidOf(home)))
      await sleep(2000)
      const run = await cli(home, ["info"], { RMSCREEN_STALE_MS: "1000" })
      expect(run.stdout).toMatch(new RegExp(`监听进程：在跑（pid ${proc.pid}），但已经 \\d+ 秒没连上 Server`))
      await stopListener(proc)
    },
  ],
]

const results: { name: string; error: unknown }[] = []
try {
  startWrangler()
  await serverReady()
  for (const [name, run] of scenarios) {
    const error = await run().then(
      () => null,
      (error: unknown) => error,
    )
    results.push({ name, error })
    console.log(error ? `✗ ${name}\n${error instanceof Error ? error.message : String(error)}\n` : `✓ ${name}`)
  }

  // 屏名不能出现在任何命令的输出和日志里
  const screens = await Promise.all(homes.map((home) => screenOf(home).catch(() => null)))
  const logs = await Promise.all(homes.map(logOf))
  const leaked = screens.filter((screen): screen is string => screen !== null).filter((screen) => [...outputs, ...logs].some((text) => text.includes(screen)))
  results.push({ name: "屏名没有出现在任何输出和日志里", error: leaked.length ? new Error(`泄露了 ${leaked.length} 个屏名`) : null })
  console.log(
    leaked.length
      ? `✗ 屏名出现在了输出或日志里：\n${[...outputs, ...logs].filter((text) => leaked.some((screen) => text.includes(screen))).map((text) => text.slice(0, 300)).join("\n---\n")}`
      : "✓ 屏名没有出现在任何输出和日志里",
  )
} finally {
  // 清理：监听进程（包括 show 在后台带起来的）、假设备、Rex 窗口、wrangler、临时目录
  await Promise.all(homes.map(async (home) => {
    const pid = await pidOf(home)
    if (alive(pid)) process.kill(pid, "SIGTERM")
  }))
  children.forEach((child) => child.exitCode === null && child.kill("SIGTERM"))
  // 兜底：凡是还在跑这次编译出的 rmscreen 的进程（比如 show 在后台带起来、pid 文件没来得及写的监听进程）都停掉
  Bun.spawnSync(["pkill", "-f", bin])
  windows.forEach(({ block, window }) => Bun.spawnSync(["rex", "window", "close", "-s", block, window]))
  await stopWrangler()
  await rm(scratch, { recursive: true, force: true })
}

const failed = results.filter((result) => result.error)
console.log(`\n${results.length - failed.length}/${results.length} 个场景通过`)
if (failed.length && wranglerLog.length) console.log(`\nwrangler 最后的输出：\n${wranglerLog.join("").slice(-2000)}`)
process.exit(failed.length ? 1 : 0)

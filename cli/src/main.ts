// rmscreen：把 HTML 页面推到第二块屏，并把屏上的操作送回推这页的 agent。用法见 cli/README.md。
import { unlink } from "node:fs/promises"
import { parseArgs } from "node:util"
import { listen, wait, type ListenerState } from "./listen"
import { CONTROL, chars, Fail, files, listenerPid, NO_CONFIG, readConfig, writeConfig } from "./paths"
import { rex, type Rex } from "./rex"
import { getInfo, getScreenshot, putStatus } from "./server"
import { show } from "./show"

const USAGE = `用法：
  rmscreen setup <Server 地址>          绑定 Server（第一次会生成屏名）
  rmscreen info                        查看配置、设备和监听进程的状态
  rmscreen show <文件.html> [--title 标题]  推一页
  rmscreen status <文字>                推一行状态文字（空字符串表示清除）
  rmscreen screenshot <输出.png>        取设备截图
  rmscreen listen [--assume-ready]      在前台运行监听进程（通常由 show 自动在后台启动）
  rmscreen wait [--timeout 秒]          不在 Rex 里时，等下一条操作（默认最多等 240 秒）`

const main = async () => {
  const { values: flags, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    allowPositionals: true,
    options: { title: { type: "string" }, timeout: { type: "string" }, "assume-ready": { type: "boolean" }, help: { type: "boolean", short: "h" } },
  })
  const [command, arg] = positionals
  const needArg = (what: string) => {
    if (arg === undefined) throw new Fail(`缺少${what}\n\n${USAGE}`)
    return arg
  }

  if (command === "setup") {
    const server = needArg(" Server 地址").replace(/\/+$/, "")
    if (!URL.canParse(server) || !["http:", "https:"].includes(new URL(server).protocol)) throw new Fail(`Server 地址要以 http:// 或 https:// 开头：${server}`)
    // 只有文件不存在才算第一次；存在但读不了（用户手改 commands 改坏了）就报错，不覆盖、不换屏名
    const old = await readConfig().catch((error: Error) => {
      if (error.message === NO_CONFIG) return null
      throw error
    })
    // 屏名只在第一次生成：24 位小写字母和数字
    const screen = old?.screen ?? Array.from(crypto.getRandomValues(new Uint8Array(24)), (byte) => "abcdefghijklmnopqrstuvwxyz0123456789"[byte % 36]).join("")
    if (old && old.server !== server) {
      // 换了 Server：旧的监听进程还连着旧地址，记的序号也是旧 Server 的，都不能再用
      const pid = await listenerPid()
      if (pid !== null) process.kill(pid, "SIGTERM")
      await unlink(files.listener).catch(() => {})
    }
    const config = { ...old, server, screen }
    await writeConfig(config)
    const ok = await getInfo(config).then(
      () => true,
      (error: Error) => {
        console.error(`配置已保存，但${error.message}`)
        return false
      },
    )
    if (ok) console.log(`已绑定 Server ${server}`)
    return ok ? 0 : 1
  }

  if (command === "info") {
    const config = await readConfig()
    const info = await getInfo(config).catch((error: Error) => error)
    const pid = await listenerPid()
    console.log(`Server：${config.server}`)
    console.log(`屏名：${config.screen.slice(0, 4)}…`)
    console.log(info instanceof Error ? info.message : `设备：${info.device === "online" ? "在线" : "不在线"}\n当前页：${info.page_id ?? "（无）"}`)
    // 进程在跑不等于连着：监听进程每次确认连接是好的都记下时间，太久没确认就说出来。
    // 还没有记录（这个进程启动后一直没连上过）时从它启动算起：listener.pid 是它启动时写的。RMSCREEN_STALE_MS 只给测试用
    const state: ListenerState | null = await Bun.file(files.listener)
      .json()
      .catch(() => null)
    const quiet = Math.floor((Date.now() - (state?.alive_at ? Date.parse(state.alive_at) : Bun.file(files.pid).lastModified)) / 1000)
    const stale = quiet * 1000 > (Number(process.env.RMSCREEN_STALE_MS) || 60_000)
    console.log(
      `监听进程：${pid === null ? "没在跑" : `在跑（pid ${pid}）`}${pid !== null && stale ? `，但已经 ${quiet < 120 ? `${quiet} 秒` : `${Math.floor(quiet / 60)} 分钟`}没连上 Server（日志：${files.log}）` : ""}`,
    )
    console.log(`登记的命令：${Object.keys(config.commands ?? {}).join("、") || "（无）"}`)
    return info instanceof Error ? 1 : 0
  }

  if (command === "show") return show(await readConfig(), needArg("页面文件"), flags.title)

  if (command === "status") {
    const text = needArg("状态文字")
    if (chars(text) > 80 || CONTROL.test(text)) throw new Fail("状态文字最多 80 个字符，只能是一行，不能有控制字符")
    const { device } = await putStatus(await readConfig(), text)
    console.log(device === "online" ? "已发给设备。" : "设备不在线，连上后会显示。")
    return 0
  }

  if (command === "screenshot") {
    const out = needArg("输出文件")
    const png = await getScreenshot(await readConfig())
    await Bun.write(out, png)
    console.log(`已存到 ${out}（${png.length} 字节）`)
    return 0
  }

  if (command === "listen") {
    // --assume-ready 只给不上报状态的非 agent 窗口用（集成测试里跑 cat 的窗口）：窗口还在就当作可以输入
    const target: Rex = flags["assume-ready"] ? { ...rex, state: async (block) => ((await rex.state(block)) === "gone" ? "gone" : "ready") } : rex
    return listen(await readConfig(), target)
  }

  if (command === "wait") {
    const timeout = Number(flags.timeout ?? 240)
    if (!Number.isFinite(timeout) || timeout < 0) throw new Fail("--timeout 要是不小于 0 的秒数")
    return wait(timeout)
  }

  console.log(USAGE)
  return command === undefined || flags.help ? 0 : 1
}

process.exit(
  await main().catch((error: Error & { code?: string }) => {
    // 参数写错（parseArgs 抛的）和 Fail 一样只给一句话
    const brief = error instanceof Fail || error.code?.startsWith("ERR_PARSE_ARGS")
    console.error(brief ? `${error.message}${error instanceof Fail ? "" : `\n\n${USAGE}`}` : (error.stack ?? String(error)))
    return 1
  }),
)

// show：生成页面 id、记下是哪个 Rex 窗口推的、存历史、发给 Server、确保监听进程在跑。
import { closeSync, mkdirSync, openSync } from "node:fs"
import { unlink } from "node:fs/promises"
import path from "node:path"
import { CONTROL, chars, dirs, Fail, files, listenerPid, RUN_NAME, type Config } from "./paths"
import { putPage } from "./server"

// 一份页面的绑定：listen 收到这份页面上的操作时，靠它找到要输入的窗口。
// links、runs 是这页里所有 <a> 的 href 和 data-run 的值：系统动作只执行页面里本来就有的
export type Binding = { id: string; title: string | null; block: string | null; file: string; cwd: string; time: string; links: string[]; runs: string[] }

// 属性值里的字符引用按 HTML 的规则解码成设备解析后看到的值（&amp; → &）。HTMLRewriter 给的是原文。
// 不带完整的具名引用表（两千多个），所以只解码拿得准的写法，拿不准浏览器会怎么解码的返回 null，由调用处报错：
// - 数字引用，带不带分号都解码；0、代理区、超出范围、0x80–0x9F（浏览器会换成别的字符）拿不准；
// - 带分号的具名引用只认 NAMED 里的几个，其余（&NewLine;、&colon; …）拿不准；
// - 不带分号的「&名字」后面紧跟 = 时，HTML 规定在属性里原样保留（链接里常见的 ?a=1&b=2），其余拿不准。
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" }
const decode = (text: string) => {
  let unsure = false
  const decoded = text.replace(
    /&(?:#(\d+);?|#[xX]([0-9a-fA-F]+);?|([a-zA-Z][a-zA-Z0-9]*)(;?))/g,
    (whole: string, dec: string | undefined, hex: string | undefined, name: string | undefined, semicolon: string | undefined, offset: number) => {
      if (dec !== undefined || hex !== undefined) {
        const code = dec !== undefined ? Number(dec) : parseInt(hex as string, 16)
        const bad = code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) || (code >= 0x80 && code <= 0x9f)
        if (bad) unsure = true
        return bad ? whole : String.fromCodePoint(code)
      }
      if (semicolon && Object.hasOwn(NAMED, name as string)) return NAMED[name as string]
      if (!semicolon && text[offset + whole.length] === "=") return whole
      unsure = true
      return whole
    },
  )
  return unsure ? null : decoded
}

export async function show(config: Config, file: string, titleFlag: string | undefined) {
  const source = Bun.file(file)
  if (!(await source.exists())) throw new Fail(`找不到文件 ${file}`)
  if (source.size > 524288) throw new Fail(`页面有 ${source.size} 字节，超过了 512 KB 的上限`)
  const html = await source.text()
  // <title> 里可能有换行和多余的空白，合成一行
  const title = (titleFlag ?? html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1])?.replace(/\s+/g, " ").trim() || null
  if (title !== null && (CONTROL.test(title) || chars(title) > 100)) throw new Fail("标题最多 100 个字符，而且不能有控制字符")

  // 设备会上报的属性在这里先查一遍（spec：推页面时就检查），免得点了之后才被监听进程整条丢弃。
  // 同时记下页面里的链接和 data-run：系统动作只执行页面里本来就有的
  const links: string[] = []
  const runs: string[] = []
  const problems: string[] = []
  const warnings: string[] = []
  new HTMLRewriter()
    .on("[data-action], [data-toggle], [data-run], a[href], input", {
      element: (element) => {
        const tag = element.tagName.toLowerCase()
        const attr = (name: string) => {
          const raw = element.getAttribute(name)
          const value = raw === null ? null : decode(raw)
          if (raw !== null && value === null) {
            problems.push(`<${tag}> 的 ${name} 里有拿不准会被解析成什么的字符引用（如 &NewLine;、&colon;），请直接写字符，& 本身写成 &amp;：${JSON.stringify(raw.slice(0, 60))}`)
          }
          return value
        }
        ;["id", "data-action", "data-name", "data-value", ...(tag === "input" ? ["name", "value"] : [])].forEach((name) => {
          const value = attr(name)
          if (value !== null && (CONTROL.test(value) || chars(value) > 200)) problems.push(`<${tag}> 的 ${name} 不能有换行或控制字符，最多 200 个字符：${JSON.stringify(value.slice(0, 60))}`)
        })
        const run = attr("data-run")
        if (run !== null) {
          if (RUN_NAME.test(run)) runs.push(run)
          else problems.push(`data-run 只能用小写字母、数字和连字符，最多 64 个：${JSON.stringify(run.slice(0, 60))}`)
          if (RUN_NAME.test(run) && !Object.hasOwn(config.commands ?? {}, run)) warnings.push(`data-run="${run}" 在本机没有登记命令，点了不会执行`)
        }
        const href = tag === "a" ? attr("href") : null
        if (href !== null) {
          if (CONTROL.test(href) || chars(href) > 2000) problems.push(`链接不能有换行或控制字符，最多 2000 个字符：${JSON.stringify(href.slice(0, 60))}`)
          else links.push(href)
          if (!(URL.canParse(href) && new URL(href).protocol === "https:")) warnings.push(`链接 ${JSON.stringify(href.slice(0, 80))} 不是 https，点了不会打开`)
        }
      },
    })
    .transform(html)
  if (problems.length) throw new Fail(`页面里有点了也送不回来的属性，没有推送：\n${[...new Set(problems)].slice(0, 10).join("\n")}`)
  // 提醒写到标准错误，标准输出第一行仍是那行 JSON
  ;[...new Set(warnings)].slice(0, 10).forEach((warning) => console.error(`提醒：${warning}`))

  const now = new Date()
  const id = crypto.randomUUID()
  const bindingFile = path.join(files.pages, `${id}.json`)
  const binding: Binding = { id, title, block: process.env.REX_BLOCK || null, file: path.resolve(file), cwd: process.cwd(), time: now.toISOString(), links: [...new Set(links)], runs: [...new Set(runs)] }
  await Bun.write(bindingFile, JSON.stringify(binding, null, 2) + "\n")
  const pad = (n: number) => String(n).padStart(2, "0")
  const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  await Bun.write(path.join(dirs.history, day, `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${id.slice(0, 8)}.html`), html)

  const result = await putPage(config, { id, html, title }).catch(async (error: unknown) => {
    await unlink(bindingFile)
    throw error
  })
  // 第一次推页面时监听进程还没有起点：从这一页送出时 Server 上最后一条操作接着取，不重放更早的操作
  if (!(await Bun.file(files.listener).exists())) await Bun.write(files.listener, JSON.stringify({ seq: result.last_seq }) + "\n")
  await ensureListener()

  console.log(JSON.stringify({ id, device: result.device, displayed: result.displayed, screens: result.screens, truncated: result.truncated, error: result.error }))
  if (result.error !== null) {
    console.log(`设备没能显示这一页：${result.error}`)
    return 1
  }
  console.log(
    result.device === "offline"
      ? "设备不在线。页面已存在 Server 上，设备连上后会显示。"
      : result.displayed
        ? `已显示，共 ${result.screens} 屏${result.truncated ? "（超过 8 屏，后面的截掉了）" : ""}。`
        : "已发给设备，但 3 秒内没有收到它显示好的回执。",
  )
  return 0
}

// 监听进程不在跑就在后台启动一个，不等它。它的输出写到文件，不占用当前命令的标准输出。
export async function ensureListener() {
  if ((await listenerPid()) !== null) return
  mkdirSync(dirs.state, { recursive: true })
  const out = openSync(files.out, "a")
  // 编译出来的可执行文件里 Bun.main 在 /$bunfs/ 下，直接调自己；用 bun 跑源码时要带上脚本路径
  const self = Bun.main.startsWith("/$bunfs/") ? [process.execPath] : [process.execPath, Bun.main]
  Bun.spawn([...self, "listen"], { cwd: dirs.state, detached: true, stdio: ["ignore", out, out] }).unref()
  closeSync(out)
}

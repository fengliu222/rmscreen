// 手工联调用的假设备：以设备身份连上 Server，照协议回执，并能在终端里发操作。
// 用法：node server/scripts/fake-device.mjs --url ws://localhost:8787 --screen <屏名>
// 终端输入：action <名字> [JSON 形式的 values]，例如 action go {"x":true}
//           open <href>          以系统动作「打开链接」上报，例如 open https://example.com
//           run <名字>            以系统动作「执行登记的命令」上报，例如 run open-report
// CLI 部分会用这个脚本测自己的东西，命令行参数和行为不要再改。
import { createInterface } from "node:readline"
import { parseArgs } from "node:util"
import WebSocket from "ws"

const { values: args } = parseArgs({ options: { url: { type: "string" }, screen: { type: "string" } } })
if (!args.url || !args.screen) {
  console.error("用法：node server/scripts/fake-device.mjs --url ws://localhost:8787 --screen <屏名>")
  process.exit(2)
}

// 1×1 灰度 PNG
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==", "base64")

let pageId = null
const socket = new WebSocket(`${args.url.replace(/\/$/, "")}/v1/screens/${args.screen}/device`)
const send = (message) => socket.send(JSON.stringify(message))

socket.on("open", () => {
  console.log(`已连上 ${args.url}，屏名 ${args.screen}`)
  send({ type: "hello", protocol: 1, width: 1404, height: 1872, page_id: pageId })
})

socket.on("message", (data, isBinary) => {
  if (isBinary) return
  const message = JSON.parse(String(data))
  if (message.type === "page") {
    pageId = message.id
    console.log(`页面 ${message.id}  标题 ${message.title ?? "(无)"}  HTML ${Buffer.byteLength(message.html)} 字节`)
    send({ type: "displayed", id: message.id, screens: 1, truncated: false })
  } else if (message.type === "status") {
    console.log(`状态文字：${message.text === "" ? "(清除)" : message.text}`)
  } else if (message.type === "screenshot") {
    console.log(`截图请求 ${message.request_id}`)
    send({ type: "screenshot", request_id: message.request_id, bytes: PNG.length })
    socket.send(PNG)
  } else {
    console.log(`不认识的消息：${String(data)}`)
  }
})

socket.on("close", (code, reason) => {
  console.log(`连接断开（${code}${reason.length ? ` ${reason}` : ""}）`)
  process.exit(code === 1000 ? 0 : 1)
})
socket.on("error", (error) => console.error(`连接出错：${error.message}`))

createInterface({ input: process.stdin }).on("line", (line) => {
  const system = line.trim().match(/^(open|run)\s+(\S+)$/)
  if (system) {
    if (!pageId) return console.log("还没收到页面，不能发操作")
    const action = system[1] === "open" ? { type: "open", href: system[2] } : { type: "run", name: system[2] }
    send({ type: "event", page_id: pageId, kind: "system", action: null, element: system[1], values: {}, system: action })
    return console.log(`已发系统动作 ${system[1]} ${system[2]}`)
  }
  const match = line.trim().match(/^action\s+(\S+)(?:\s+(.+))?$/)
  if (!match) return console.log("输入格式：action <名字> [JSON 形式的 values]、open <href> 或 run <名字>")
  if (!pageId) return console.log("还没收到页面，不能发操作")
  const values = (() => {
    try {
      return match[2] ? JSON.parse(match[2]) : {}
    } catch {
      return null
    }
  })()
  if (typeof values !== "object" || values === null || Array.isArray(values)) return console.log("values 要写成 JSON 对象，例如 {\"x\":true}")
  send({ type: "event", page_id: pageId, kind: "action", action: match[1], element: match[1], values, system: null })
  console.log(`已发操作 ${match[1]}`)
})

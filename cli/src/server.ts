// 对 Server 的 HTTP 调用和监听通道的地址。路径和字段见 protocol/README.md。
// 报错里只写 Server 地址，不写带屏名的完整 URL：屏名是别人找不到这块屏的唯一门槛。
import { Fail, type Config } from "./paths"

export type Value = string | string[] | boolean | null
export type ScreenEvent = {
  seq: number
  time: string
  screen: string
  page_id: string
  kind: "action" | "change" | "system"
  action: string | null
  element: string
  values: Record<string, Value>
  system: { type: "open"; href: string } | { type: "run"; name: string } | null
}

const request = async (config: Config, urlPath: string, init: RequestInit = {}) => {
  const res = await fetch(`${config.server}/v1/screens/${config.screen}${urlPath}`, { ...init, signal: AbortSignal.timeout(10_000) }).catch(
    (error: Error & { code?: string }) => {
      throw new Fail(`连不上 Server ${config.server}：${error.name === "TimeoutError" ? "10 秒内没有响应" : (error.code ?? error.name)}`)
    },
  )
  if (res.ok) return res
  if (res.status === 504 && urlPath === "/screenshot") throw new Fail("设备不在线，或 5 秒内没有回截图")
  const body: { message?: unknown } | null = await res.json().catch(() => null)
  throw new Fail(`Server ${config.server} 返回 ${res.status}${typeof body?.message === "string" ? `：${body.message}` : ""}`)
}

const put = (config: Config, urlPath: string, body: unknown) =>
  request(config, urlPath, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })

export async function putPage(
  config: Config,
  page: { id: string; html: string; title: string | null },
): Promise<{ id: string; device: "online" | "offline"; displayed: boolean; screens: number | null; truncated: boolean | null; error: string | null; last_seq: number }> {
  // 没有标题时不带 title 字段：Server 照 schema 检查，title: null 是 400
  return (await put(config, "/page", page.title === null ? { id: page.id, html: page.html } : page)).json()
}

export async function putStatus(config: Config, text: string): Promise<{ device: "online" | "offline" }> {
  return (await put(config, "/status", { text })).json()
}

export async function getInfo(config: Config): Promise<{ device: "online" | "offline"; page_id: string | null; last_seq: number }> {
  return (await request(config, "")).json()
}

export async function getScreenshot(config: Config) {
  return new Uint8Array(await (await request(config, "/screenshot")).arrayBuffer())
}

export const listenUrl = (config: Config, after: number) => `${config.server.replace(/^http/, "ws")}/v1/screens/${config.screen}/listen?after=${after}`

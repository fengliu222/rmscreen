export { Screen } from "./screen"

// 消息、路径、状态码和上限以仓库里的 protocol/README.md 为准
const route = /^\/v1\/screens\/([a-z0-9-]{1,64})(?:\/(page|status|events|screenshot|device|listen))?$/
const methods = { info: "GET", page: "PUT", status: "PUT", events: "GET", screenshot: "GET", device: "GET", listen: "GET" }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const MAX_HTML_BYTES = 512 * 1024
const MAX_WAIT_SECONDS = 60

const bad = (message: string) => Response.json({ error: "bad_request", message }, { status: 400 })
// 「字符」按 Unicode 码位数，和 JSON Schema 的 maxLength 一样
const codePoints = (text: string) => [...text].length

// 请求体必须是 JSON 对象，且只含允许的字段
const readBody = async (request: Request, allowed: string[]) => {
  const body: unknown = await request.json().catch(() => undefined)
  if (body === undefined) return "请求体不是合法的 JSON"
  if (typeof body !== "object" || body === null || Array.isArray(body)) return "请求体不是 JSON 对象"
  const extra = Object.keys(body).find((key) => !allowed.includes(key))
  if (extra) return `不认识的字段 ${extra}`
  return body as Record<string, unknown>
}

export default {
  async fetch(request, env) {
    const match = new URL(request.url).pathname.match(route)
    if (!match) return new Response("not found", { status: 404 })
    const [, screen, endpoint = "info"] = match as [string, string, keyof typeof methods | undefined]
    if (request.method !== methods[endpoint]) return new Response("method not allowed", { status: 405 })
    const stub = env.SCREEN.getByName(screen)

    if (endpoint === "info") return Response.json(await stub.info())

    if (endpoint === "page") {
      const body = await readBody(request, ["id", "html", "title"])
      if (typeof body === "string") return bad(body)
      if (typeof body.id !== "string" || !uuid.test(body.id)) return bad("id 不是 UUID")
      if (typeof body.html !== "string") return bad("html 缺失或不是字符串")
      if (body.title !== undefined && typeof body.title !== "string") return bad("title 不是字符串")
      if (typeof body.title === "string" && codePoints(body.title) > 100) return bad("title 超过 100 个字符")
      if (new TextEncoder().encode(body.html).byteLength > MAX_HTML_BYTES) return new Response("page too large", { status: 413 })
      return Response.json(await stub.putPage({ id: body.id, html: body.html, title: body.title ?? null }))
    }

    if (endpoint === "status") {
      const body = await readBody(request, ["text"])
      if (typeof body === "string") return bad(body)
      if (typeof body.text !== "string") return bad("text 缺失或不是字符串")
      if (codePoints(body.text) > 80) return bad("状态文字超过 80 个字符")
      if (/\p{Cc}/u.test(body.text)) return bad("状态文字只能是一行，不能含换行或其他控制字符")
      return Response.json(await stub.putStatus(body.text))
    }

    if (endpoint === "screenshot") {
      const png = await stub.screenshot()
      return png ? new Response(png, { headers: { "content-type": "image/png" } }) : new Response("device did not answer", { status: 504 })
    }

    // after 缺省 0；wait 缺省 0，大于 60 按 60 算
    const query = new URL(request.url).searchParams
    const [after, wait] = [query.get("after") ?? "0", query.get("wait") ?? "0"]
    if (!/^\d+$/.test(after)) return bad("after 不是非负整数")
    if (!/^\d+$/.test(wait)) return bad("wait 不是非负整数")

    if (endpoint === "events") return Response.json(await stub.events(Number(after), Math.min(Number(wait), MAX_WAIT_SECONDS)))

    if (request.headers.get("Upgrade") !== "websocket") return new Response("expected websocket upgrade", { status: 426 })
    return stub.fetch(request)
  },
} satisfies ExportedHandler<Env>

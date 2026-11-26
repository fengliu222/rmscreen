// 和 Rex 的交互：查窗口里的 agent 处在什么状态、往窗口里输入一行。
// 判断规则照 rex-epic（rex_epic/rexctl.py 的 state 和 agents.py 的 deliver）：
// 只有 agent 停在自己的输入处时才输入。往权限确认框或启动界面里输入会替用户作答，
// 正在干活的 agent 也可能在回车落下之前弹出确认框。
export type PaneState = "ready" | "busy" | "gone" // busy：working、blocked、no-status、超时或读不懂；gone：窗口或里面的程序没了
export type Rex = { state(block: string): Promise<PaneState>; sendLine(block: string, text: string): Promise<boolean> }

const run = async (args: string[]) => {
  const proc = Bun.spawn(["rex", ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 5000 })
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  return { stdout, exitCode, timedOut: proc.signalCode !== null }
}

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

export const rex: Rex = {
  async state(block) {
    // 传 -s 时用完整的 block ID，Rex 会找包含它的那个会话
    const [proc, status] = await Promise.all([
      run(["block", "call", "-s", block, "-b", block, "process"]),
      run(["block", "call", "-s", block, "-b", block, "program_status"]),
    ])
    if (proc.timedOut || status.timedOut) return "busy"
    const processInfo = parse(proc.stdout) as { child?: unknown; foreground?: { pid?: unknown } } | null
    if (proc.exitCode !== 0 || !processInfo?.child) return "gone"
    const records = (parse(status.stdout) as { records?: { state?: unknown; id?: unknown; owner?: { pid?: unknown } }[] } | null)?.records
    if (status.exitCode !== 0 || !Array.isArray(records)) return "busy"
    // 带 id 的是程序的后台任务各自的记录（Claude Code 的后台命令等），程序本身的状态是不带 id 的那条
    const last = records.filter((record) => record.id === undefined || record.id === null).at(-1)
    // 报这条状态的程序必须就是现在前台的程序。agent 退出回到 shell 后，Rex 还留着它最后一条 idle，
    // 这时前台已经是 shell，不能把这行字当命令输进去（cli/test/rex.manual.md 第 5 节）。
    const foreground = processInfo.foreground?.pid
    return typeof last?.state === "string" && !["working", "blocked", "unknown"].includes(last.state) && typeof foreground === "number" && last.owner?.pid === foreground
      ? "ready"
      : "busy"
  },
  async sendLine(block, text) {
    if ((await run(["send", "-s", block, "-b", block, "--", text])).exitCode !== 0) return false
    return (await run(["send-key", "-s", block, "-b", block, "enter"])).exitCode === 0
  },
}

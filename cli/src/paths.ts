// 三个目录的位置、配置的读写，以及几处共用的小东西。
import os from "node:os"
import path from "node:path"

// 给用户看的错误：main 只打印 message，不打印调用栈
export class Fail extends Error {}

const home = process.env.RMSCREEN_HOME
export const dirs = home
  ? { config: path.join(home, "config"), state: path.join(home, "state"), history: path.join(home, "history") }
  : {
      config: path.join(os.homedir(), ".config", "rmscreen"),
      state: path.join(os.homedir(), ".local", "state", "rmscreen"),
      history: path.join(os.homedir(), ".local", "share", "rmscreen", "history"),
    }

export const files = {
  config: path.join(dirs.config, "config.json"),
  pages: path.join(dirs.state, "pages"),
  pending: path.join(dirs.state, "pending"),
  listener: path.join(dirs.state, "listener.json"),
  pid: path.join(dirs.state, "listener.pid"),
  log: path.join(dirs.state, "listen.log"),
  // 后台监听进程自己的标准输出和标准错误，只用来留下崩溃信息
  out: path.join(dirs.state, "listen.out"),
}

// commands：登记的命令，名字 → 程序和参数。页面里 data-run="名字" 的元素被点了，监听进程就执行它
export type Config = { server: string; screen: string; commands?: Record<string, string[]> }

export const RUN_NAME = /^[a-z0-9-]{1,64}$/

export const NO_CONFIG = "还没有配置：先运行 rmscreen setup <Server 地址>"

export async function readConfig(): Promise<Config> {
  const file = Bun.file(files.config)
  if (!(await file.exists())) throw new Fail(NO_CONFIG)
  const config = (await file.json().catch(() => {
    throw new Fail(`${files.config} 不是合法的 JSON，请先改好`)
  })) as Config
  // commands 是用户自己手写的，在这里检查一次
  const commands: unknown = config.commands
  const valid =
    commands === undefined ||
    (typeof commands === "object" &&
      commands !== null &&
      !Array.isArray(commands) &&
      Object.entries(commands).every(([name, argv]) => RUN_NAME.test(name) && Array.isArray(argv) && argv.length > 0 && argv.every((arg) => typeof arg === "string")))
  if (!valid) throw new Fail(`${files.config} 里的 commands 格式不对：要写成 { "名字": ["程序", "参数", …] }，名字只能用小写字母、数字和连字符`)
  return config
}

export const writeConfig = (config: Config) => Bun.write(files.config, JSON.stringify(config, null, 2) + "\n")

// listener.pid 记的进程还活着、并且确实是 rmscreen listen 时返回它的 pid。
// 只看进程在不在不够：电脑重启后旧的 pid 可能已经分给了别的程序。
export async function listenerPid() {
  const pid = Number(await Bun.file(files.pid).text().catch(() => ""))
  if (!Number.isInteger(pid) || pid <= 0) return null
  const ps = Bun.spawnSync(["ps", "-p", String(pid), "-o", "command="])
  return ps.exitCode === 0 && /\blisten\b/.test(ps.stdout.toString()) ? pid : null
}

// 按 Unicode 码位数长度（协议里的「字符」）
export const chars = (text: string) => [...text].length
export const CONTROL = /\p{Cc}/u

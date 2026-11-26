# 手工验证：通过 rex 命令行查窗口状态、往窗口里输入一行

2026-11-26 在 Rex 0.1.0-preview.23 上做的。只用了新开的、跑 `cat` 的窗口，没有往任何 agent 的窗口里输入过东西。

## 1. 开一个跑 `cat` 的窗口

```sh
rex window new rmscreen-manual --focus=false --json -- cat
# {"window_id": "window:01a213c9-…", "block_ids": ["block:01a213c9-0bca-7449-aea7-8c830bda5038"], …}
```

## 2. 直接调用 `cli/src/rex.ts`

用一个小脚本调 `rex.state(block)` 和 `rex.sendLine(block, text)`：

```text
state: busy        # cat 从不上报状态（program_status 的 records 为空，即 no-status），按规则算作不能输入
send: true
```

`rex capture -s <block> -b <block> --trim` 的输出：

```text
[rmscreen] 测试一行 中文 「引号」
[rmscreen] 测试一行 中文 「引号」
```

出现两遍是因为终端自己回显一遍、`cat` 又输出一遍；这一行本身是完整的。集成脚本 `cli/e2e/run.ts` 的接收窗口改用 `stty -icanon -echo; cat > 文件`，文件里每次输入正好一行，用来逐字核对。

`-s` 传完整的 block ID 是可行的：上面所有命令都是 `-s <block> -b <block>`，没有另外记会话。

## 3. 关掉窗口后

```sh
rex window close -s <block> <window>
rex block call -s <block> -b <block> process
# Error: block target "block:…" not found: session scope: no open block has ID "block:…"   （退出码 3）
```

`rex.state(<block>)` 返回 `gone`。

## 4. 一个正在干活的 agent 窗口

只读地查了跑这次开发的 agent 自己的窗口（没有输入任何东西）：

```sh
rex block call -s "$REX_BLOCK" -b "$REX_BLOCK" program_status   # 最后一条记录 state: "working"
```

`rex.state` 返回 `busy`。

## 5. agent 退出后 Rex 还留着它最后的状态

Rex 的 `program_status` 记的是程序经 OSC 7501 转义序列报上来的状态（Claude Code 发的格式是 `ESC ] 7501 ; state=idle BEL`），每条记录带 `owner.pid`。在一次性窗口里用 `printf` 模拟：

```sh
# 报状态的子进程是单独的前台作业，报完 idle 就退出，前台回到 shell，再 exec 成 cat
rex window new rmscreen-osc --focus=false --json -- sh -c 'set -m; sh -c "printf \"\\033]7501;state=idle\\007\"; sleep 0.3"; exec cat'
rex block call -s <block> -b <block> process          # foreground.pid = 86531（cat）
rex block call -s <block> -b <block> program_status   # 最后一条 state: "idle"，owner.pid = 86549（已经退出的那个子进程）
```

也就是说，agent 退出回到 shell 之后，Rex 仍报告它最后的 `idle`。只看 `state` 的话，那一行字会被输进 shell 并回车，而行里的 `$(…)`、反引号会被 shell 展开。

所以 `rex.state` 另加一条：**最后一条状态的 `owner.pid` 必须等于现在前台进程的 pid** 才算 `ready`。改完后：

| 窗口 | `rex.state` |
| --- | --- |
| 自己报 idle 后 `exec cat`（pid 不变，模拟空闲的 agent） | `ready` |
| 上面那个「报完就退出、前台换成别的程序」的窗口 | `busy` |
| 报 `blocked` | `busy` |
| 跑这次开发的 agent 自己的窗口（`working`） | `busy` |
| 本机两个真的、空闲的 Claude Code 窗口（只读查询，没有输入） | `ready` |

当时本机所有 Claude Code 窗口的 `owner.pid` 都等于 `foreground.pid`，包括从登录 shell 里启动的。这几种情况都已写进 `cli/e2e/run.ts`，用真的状态判断（不带 `--assume-ready`）跑。

## 6. 一个窗口里有几条状态记录

Claude Code 跑着后台命令时，窗口里会多出带 `id` 的记录（每个后台任务一条），程序本身的状态是不带 `id` 的那条：

```text
records: [{"state":"working","id":null,…}, {"state":"working","id":"bvsu9g6e6",…}]
```

后台任务的记录可能排在最后，所以 `rex.state` 只看不带 `id` 的那条，而不是最后一条。改完后只读地查了本机所有有记录的窗口：6 个空闲（`idle`、`done`）的 Claude Code 窗口是 `ready`，4 个在干活的（其中一个带后台任务记录）是 `busy`。

## 没有验证的

- 真的 agent 停在权限确认框上（`blocked`）时：用 `printf` 报 `blocked` 的窗口验证了判断，但没有在真的 Claude Code 上触发过确认框。
- Codex 等其他 agent：没有在跑的 Codex 窗口可查。如果某个 agent 是经包装程序启动、报状态的进程和前台进程不是同一个 pid，它会一直被判成不能输入（安全的一侧：不输入，10 分钟后放弃，留在 `pending/`）。要在联调时确认。
- 真的 agent「从干活到空闲」时的补送：用 `printf` 先报 `working`、再报 `idle` 的窗口验证了，真 agent 上没试。

# 设备端程序

reMarkable 2 上的渲染程序 `rmscreen-screen`：把收到的 HTML 排版显示出来，把点按传回去。

程序分两半：

- `core/`：Rust 静态库。用 Blitz 排版、绘制、命中测试，管理按下和开关的状态，对外是一组 C 函数。
- `app/`：Qt Quick 程序。用 reMarkable 官方的 epaper 后端上屏，处理触摸。画面由 `QQuickPaintedItem` 直接画 Rust 缓冲区里的像素。

程序独占屏幕，运行期间官方界面 xochitl 是停着的。消息格式以仓库的 `protocol/README.md` 为准。

## 程序做什么

**连接。** 程序主动连 `<server>/v1/screens/<screen>/device`（`http` 开头的地址用 `ws://`，`https` 开头的用 `wss://`），设备上不开任何端口。连上先发 `hello`，带上正在显示的那份页面的 id。断了按 1、2、4、8、16、30、30… 秒重连；每 20 秒发一次 WebSocket ping，60 秒什么都没收到就断开重连。没连上的时候照常能翻屏、回看、点按，操作攒着（最多 50 条，超出丢最旧的），连上后按顺序补发。

**页面。** 收到 `page` 就排版、显示，回 `displayed`（分了几屏、有没有截断）；显示不了回 `page_error`，屏上留着原来那一页。一份页面最多 8 屏，超出的截掉。收到 `status` 把那行字显示在状态条上。收到 `screenshot` 回一张 PNG（Qt 画出的内容，不等于面板实际显示）。

**点按。** 页面约定见 skill 的说明，和原型一致：`data-action` 是按钮，`data-toggle` 是开关或单选组的一项，原生 checkbox 和 radio 也能用。按钮按下后黑底白字 1.2 秒。点了按钮发 `kind: action`，开关变了发 `kind: change`，都带着页面上所有开关当时的值。`action`、`element`、`values` 的键和字符串值发出前去掉控制字符、截到 200 个字符。

**系统动作。** 点在 `<a href>` 上发 `kind: system`、`system: {type: open, href}`；点在带 `data-run="名字"` 的元素上发 `system: {type: run, name}`。两种都显示按下的样子，设备自己不打开任何东西，由电脑决定。同一个元素有 `data-action` 时当普通按钮。`href`（1 到 2000 个字符、不含控制字符）和 `name`（`^[a-z0-9-]{1,64}$`）原样上报，不截断，不合规的不发，只写日志。其余操作的 `system` 为 `null`。默认样式给链接加下划线。

**历史。** 保留最近 10 份页面，存在设备上，程序重启后还在，并回到上次看的那一份、那一屏，每份页面上开关的值也一起恢复。内存里只留当前这一份画好的像素，切到另一份时重新排版（约半秒）。新页面来了加到最新的位置并切过去，不管正在看哪一份；超过 10 份删最旧的。已经在历史里的页面再推来一次（Server 在 `hello` 和它的当前页对不上时会补发，比如正在看旧的一份时重连），只回 `displayed`，不切换。

**手势。**

| 手势 | 效果 |
| --- | --- |
| 左右滑（横向超过 120 像素，且横向超过纵向的两倍） | 翻屏，向左滑是下一屏 |
| 点左右两侧各 15% 宽的地方（没点在可点元素上时） | 翻屏 |
| 向下滑（纵向超过 200 像素，且纵向大于横向） | 回到上一份（更旧的） |
| 向上滑 | 到下一份（更新的） |

到头了不动。

**待机页。** 历史里一份页面都没有时显示 `standby.html`：居中的「已连接，等待页面」或「正在连接…」，下面是当前时间（时:分），每分钟重画一次。它用同一套渲染，不算进历史。内容以后可以直接改这个文件，`{{state}}` 和 `{{time}}` 会被替换。

**状态条。** 屏幕最下面 72 像素：左边是连接状态（已连接、连接中…、已息屏）和 Server 推来的那行状态文字；右边是 `第 a/b 屏` 和 `第 m/n 份`（只有一份时不显示）；最右是 180 像素宽的退出块，点了程序退出，包装脚本恢复官方界面。

**电源键。** 按一下电源键：状态条写「已息屏」，3 秒后程序断开和 Server 的连接，请系统休眠（`systemctl suspend`，休眠前后系统自己的钩子会关掉、再打开 Wi-Fi）。再按一下唤醒：程序不退出，整屏重画，立刻重连；Wi-Fi 要十几秒才回来，醒后一分钟内每 2 秒重试一次。程序在按键按下时动作；1 秒内的重复按下忽略，从按下准备休眠起到醒后 3 秒为止的按下也都忽略（叫醒设备的那一下按键醒后会送到程序，有时比系统的「醒了」信号还早，不挡掉会立刻又睡回去）。程序自己读 `/dev/input/event0`，「醒了」以 logind 的 `PrepareForSleep` 信号为准。官方界面停着时的休眠和唤醒用 RTC 闹钟真试过，醒后约 14 秒重新连上；`e2e/power-key.sh` 经 `/dev/input/event0` 写真按键事件，验证按键会让设备睡下去、醒来那一下被忽略。用户真按电源键唤醒过一次旧程序，暴露了醒来那一下又让设备睡回去的问题，已修；新程序的真按键唤醒还要用户再试。过程和没验证的事见 `e2e/sleep.md`。

## 目录

| 路径 | 是什么 |
| --- | --- |
| `build.sh` | Mac 上的一键构建，产物是 `out/rmscreen-screen` |
| `fetch-fonts.sh` | 下载并合成中文字体，放到 `~/.cache/rmscreen/fonts/` |
| `container/` | 构建容器里跑的脚本：装 SDK 和 Rust（`setup.sh`），编 core 和 app（`build.sh`） |
| `core/` | Rust 静态库 |
| `app/` | Qt 程序 |
| `assets/fonts/` | 西文字体 |
| `assets/standby.html` | 待机页 |
| `device-side/` | 装到设备上的脚本：`run.sh`（带保护的包装脚本）、`dev.sh`（开发用）、`env.sh`、`fonts.conf`、`rmscreen.service`（开机自启的服务配置） |
| `bin/rmscreen-device` | Mac 上的管理脚本 |
| `e2e/` | 验证脚本 |

## 构建

在 Apple Silicon 的 Mac 上运行：

```sh
device/build.sh
```

它用 Apple 的 `container` 工具起一个 Linux arm64 容器 `rmscreen-build`（镜像 `python:3.12-bookworm`），把 `device/` 挂进去读写，把 SDK 安装包所在的目录挂进去只读。第一次运行时在容器里装官方 SDK（rm2 3.29.1.0，装到容器内的 `/opt/rm2sdk`）和 Rust（1.100.0，装到 `/opt/rust`），然后编 core、编 app，strip 后放到 `device/out/rmscreen-screen`。SDK 和所有构建目录都在容器自己的文件系统里，不进挂载目录：Mac 的文件系统不区分大小写，SDK 装在上面会出错。

- SDK 安装包（约 330 MB）默认放在 `~/.cache/rmscreen/`，第一次构建时按官方地址下载到那里；已经有一份的话可以用 `RMSCREEN_SDK_INSTALLER` 指过去（指到的文件不存在时不报错，照样下载到 `~/.cache/rmscreen/`）。两种都核对 sha256（地址和校验值写在 `build.sh` 里）。
- Blitz 按 git 提交号固定在 `core/Cargo.toml`，其余依赖由 `core/Cargo.lock` 固定。
- 编译参数 `-C target-cpu=cortex-a7 -C target-feature=+neon`。
- 已有的 `rmscreen-build` 容器如果挂的不是当前这份 `device/`（比如从另一个检出建的），脚本会删掉重建。

耗时（2026-11-26 在这台 Mac 上实测，容器 6 核 6 GB）：从零开始（新建容器、装 SDK、装 Rust、下载并编译全部 Rust 依赖）约 1 分 45 秒；只改了 `lib.rs` 和 `main.cpp` 时约 7 秒；什么都没改时约 2 秒。

编译 core 时 rustc 会警告 `unstable feature specified for -Ctarget-feature: neon`，说这种写法以后会变成错误。现在照常生效，原型的实测数字就是这样编出来的；哪天 Rust 升级后报错了，再换写法。

`container` 偶尔会卡在「Starting container」。脚本等一分钟还起不来就报错并给出清理命令：`pkill -f 'containers/rmscreen-build'; container rm -f rmscreen-build`，然后重跑。

## 中文字体

中文用思源黑体简体的常规、中等、粗体三个字重，合成一个 49 MB 的 TTC：`NotoSansCJKsc-RegularMediumBold.ttc`。它不进仓库，由 `device/fetch-fonts.sh` 下载、校验、合成，放到 `~/.cache/rmscreen/fonts/`；`rmscreen-device install` 从那里拷到设备（`RMSCREEN_CJK_FONT` 可以换成别的位置）。脚本要用 [uv](https://docs.astral.sh/uv/) 跑 fontTools，下载约 50 MB。

```sh
device/fetch-fonts.sh
```

下面是它做的事，手工做也一样。

来源：官方仓库 `notofonts/noto-cjk`，tag `Sans2.004`，目录 `Sans/OTF/SimplifiedChinese/`，地址形如 `https://raw.githubusercontent.com/notofonts/noto-cjk/Sans2.004/Sans/OTF/SimplifiedChinese/NotoSansCJKsc-Medium.otf`。

| 文件 | 大小 | sha256 |
| --- | --- | --- |
| `NotoSansCJKsc-Regular.otf` | 16,437,364 | `2c76254f6fc379fddfce0a7e84fb5385bb135d3e399294f6eeb6680d0365b74b` |
| `NotoSansCJKsc-Medium.otf` | 16,523,632 | `ca094f6b0001fb048ca39ddd797a0cdb0179e1e55c6561e111c49c3e6a61d7b7` |
| `NotoSansCJKsc-Bold.otf` | 17,002,248 | `b5f0d1a190a7f9b43c310a8850630af12553df32c4c050543f9059732d9b4c0a` |

用 fontTools（4.65.0，Python 3.12；4.65.0 不支持 Python 3.9）把三个 OTF 原样装进一个 TTC，不改任何表，连 `head` 表里的修改时间也不改（`python -I merge.py out.ttc Regular.otf Medium.otf Bold.otf`）：

```python
import sys
from fontTools.ttLib import TTCollection, TTFont

collection = TTCollection()
collection.fonts = [TTFont(path, lazy=True, recalcTimestamp=False) for path in sys.argv[2:]]
collection.save(sys.argv[1], shareTables=True)
```

合成结果 49,155,164 字节，md5 `83fc9f65755d54439bec4dc439e7889b`，每次运行都一样。三个字重的 family 都是 `Noto Sans CJK SC`（中等那一档的旧式族名是 `Noto Sans CJK SC Medium`，字重 500）。开发时最早那份是不带 `recalcTimestamp=False` 合成的，只有三处 `head` 表的修改时间和校验和不同，md5 是 `d98890dd9f200b9be550f9c82e4adb2e`，两份在设备上效果一样。

西文字体在 `assets/fonts/`：`NotoSans-Regular.ttf`、`NotoSans-Bold.ttf`、`NotoMono-Regular.ttf` 是原型用的那三个（取自旧固件的系统字体，版本 1.06）；`NotoSans-Medium.ttf` 是后加的，让西文的 500 字重也生效，来自 `notofonts/noto-fonts` 仓库提交 `ffebf8c1ee449e544955a7e813c54f9b73848eac` 的 `hinted/ttf/NotoSans/NotoSans-Medium.ttf`（版本 2.008，sha256 `7bbe267354704c6ad18bde24b1dbc756c8e4380ca1c3f3c25c45ec5c4471510b`）。旧固件没有 Medium，所以它和另外三个不是同一版。

程序启动时注册 `/home/root/rmscreen/fonts/` 下所有的 `.ttf`、`.otf`、`.ttc`，SVG 里的文字经 `fonts.conf` 找同一个目录。新固件的系统字体只剩两个可变字体，程序不用系统字体。

## 安装和启停

`bin/rmscreen-device` 读 `~/.config/rmscreen/config.json`（`{"server": …, "screen": …}`，由 `rmscreen` 写）和同目录的 `device.json`（`{"host": …}`）。环境变量 `RMSCREEN_CONFIG_DIR` 可以换这个目录。设备的主机指纹在第一次连接时记到同目录的 `known_hosts`，之后严格核对，不碰 `~/.ssh/known_hosts`。

```sh
device/bin/rmscreen-device host 192.168.1.23    # 设备的 Wi-Fi 地址（换成你的）
device/bin/rmscreen-device install              # 拷程序、字体、脚本，写设备上的 config.json
device/bin/rmscreen-device start                # 停掉官方界面，启动程序
device/bin/rmscreen-device status               # 程序在不在跑、xochitl 的状态、Server 怎么说
device/bin/rmscreen-device logs                 # 设备上日志的末尾
device/bin/rmscreen-device shot 画面.png         # 经 Server 取一张截图
device/bin/rmscreen-device stop                 # 程序退出，官方界面回来
```

`install` 只拷有变化的文件（按 md5 比），每个文件先 gzip、传成 `.new`，在设备上解开后一步换到位。走 USB 地址 `10.11.99.1` 时限速 8 Mbit/s：USB 这条线传大量数据会卡死，要拔插才恢复，所以大文件一律走 Wi-Fi。

`start --dev` 是开发用的：直接启动程序，不碰官方界面（要求它已经停着），程序结束后也不恢复它。

`install` 时程序要是正在跑，新文件要重启程序（`stop`，`start`）才生效。

## 开机自动进入程序（可选，默认关）

打开之后，设备每次开机先照常出现官方界面，大约 20 秒后自动换成我们的程序，连上 Server，回到上次看的那一页。实测（2026-12-03，4 次进入程序的开机）：xochitl 在开机后 9 秒左右启动，官方界面露出 20.2 到 20.5 秒；从 `systemctl reboot` 到程序在线 49 到 51 秒。

```sh
device/bin/rmscreen-device autostart on       # 从下次开机起生效
device/bin/rmscreen-device autostart status   # 开没开；这次开机是不是由它带起的程序
device/bin/rmscreen-device autostart off      # 下次开机停在官方界面
```

`on` 和 `off` 都不碰正在跑的程序，只管下次开机。重复执行不出错。`on` 要先 `install` 过（它用的是 `install` 拷到设备上的 `rmscreen.service`）；以后 `install` 发现系统里那份和新拷的不一样，会提示再执行一次 `on`。

**做了什么。** 往系统分区写两样东西，别的都不写，也不改任何别的服务：

| 路径 | 是什么 |
| --- | --- |
| `/etc/systemd/system/rmscreen.service` | 服务配置，从 `/home/root/rmscreen/rmscreen.service` 拷过去（`/home` 在开机时挂得比 systemd 读配置晚，所以不能直接链过去） |
| `/etc/systemd/system/multi-user.target.wants/rmscreen.service` | 让它开机时启动的链接 |

`off` 把这两样删掉。服务开机时运行 `run.sh boot`：等 xochitl 在运行了（最多 60 秒）再等 15 秒，然后和 `rmscreen-device start` 一样停掉 xochitl、启动程序。多等这 15 秒是因为 xochitl 的服务类型是 `simple`，systemd 说它「已启动」时它其实刚开始初始化（读文档库要 9 秒左右），不在这时去停它。服务不设自动重启，也不和 xochitl 设顺序依赖：`run.sh` 结束时要启动 xochitl，如果两者有顺序依赖，又碰上有人停这个服务，这次启动会排在停服务后面，而停服务又在等 `run.sh`，要卡到超时。所以不要用 `systemctl stop rmscreen`，用 `rmscreen-device stop`。

**最坏停在官方界面。**

- 点「退出」、`rmscreen-device stop`、程序崩溃或起不来：和平时一样回到官方界面。服务就此结束，不再自己重试，要再进程序就 `rmscreen-device start`。
- `run.sh` 的两条保护照样生效（见下面「xochitl 启动次数的保护」），拒绝时设备停在官方界面。
- 关机和重启时，服务带起的 `run.sh` 只停掉程序，不启动 xochitl：关机时 `shutdown.target` 有一个排着的启动任务，而 xochitl 和它互斥。`run.sh` 查到这个任务号才跳过，查不到或出错都照常启动 xochitl，并把查到的值写进 `xochitl-times.log`。`rmscreen-device start` 起的 `run.sh` 不在这个服务里（在那次 ssh 登录的服务里，systemd 关机时不给它发信号），要到 systemd 已经停下、最后统一结束剩下的进程时才收到信号，那时它去启动 xochitl 只会失败，和没有这个功能时一样。

**`status` 能看出是谁带起的程序**：`run.sh, started at boot by rmscreen.service` 或 `run.sh, started with rmscreen-device start`。服务带起的程序在跑时再 `start`，会说 `already running`，不会起第二个。开机后程序接管之前那 20 秒左右，`run.sh boot` 已经在等（`run.pid` 写的就是它）：这时 `status` 显示 `program: starting`，`start` 回答 `already starting`，什么都不起；`stop` 结束这次等待，xochitl 照旧在运行，这次开机不会再自己进程序。

**设了解锁密码的话**，开机时官方界面先显示解锁页，程序约 20 秒后不等输入密码就接管屏幕，屏上的页面不用密码就能看到。

**固件升级会替换整个系统分区**，这两样东西会跟着没了，设备开机停在官方界面。升级之后要的话再执行一次 `autostart on`。（没有实际升级过固件验证，按原理写的。）

**出了问题怎么回到官方界面、怎么关掉：** 在屏上点「退出」，或在电脑上 `rmscreen-device stop`，再 `rmscreen-device autostart off`。电脑连不上设备时，长按电源键关机再开机：程序起不来或被拒绝时设备都会停在官方界面。

验证脚本 `e2e/autostart.sh` 真的重启设备，见下面的表。验证过的：`systemctl reboot`（程序由 `start` 带起、由服务带起、没在跑三种情况），程序起不来时停在官方界面，`off` 之后停在官方界面；还有一次电量耗尽关机后插上电源、设备自己开机，程序照样回来（官方界面露出 20.2 秒）。长按电源键关机再开机还没有试过。

## 调试入口和验证脚本

设置了环境变量 `RMSCREEN_DEBUG_PORT` 时（`rmscreen-device start` 会把电脑上的这个变量带过去），程序在设备的 `127.0.0.1` 上开这个端口，按行收 JSON，回一行 `ok` 后断开：

| 消息 | 效果 |
| --- | --- |
| `{"type":"tap","x":…,"y":…}` | 在窗口坐标 x、y 按下再抬起（可加 `"hold": 毫秒`） |
| `{"type":"swipe","dx":…,"dy":…}` | 从页面中间按下，移开 dx、dy 后抬起 |
| `{"type":"power"}` | 电源键 |

它们作为鼠标事件送进窗口，走的是和真实触摸相同的处理路径。不设这个变量时程序不开任何端口。

`e2e/` 里的脚本对着真 Server 和真设备跑，打印 `PASS` 或 `FAIL`。它们从 `RMSCREEN_CONFIG_DIR`（默认 `~/.config/rmscreen`）的 `config.json` 取 Server 地址和屏名，经调试入口点按（默认端口 7777）。开发时 Server 用本机的 `wrangler dev`：`bun run --cwd server dev --ip 0.0.0.0 --port 8791 --persist-to <目录>`，设备上的 `config.json` 写 `http://<Mac 的局域网地址>:8791`。本机 8787 端口被别的程序占着，所以要显式给端口。

| 脚本 | 验证什么 |
| --- | --- |
| `push.sh <页面> <屏数>` | 推一页：设备在线、显示了、分的屏数对，存一张截图 |
| `tap.sh <x> <y> <action\|change\|none>` | 点一下，Server 上收到的操作种类对 |
| `reconnect.sh` | 停掉 Server，断线期间点按钮，再起回来：30 秒内连回，那条操作补发到了，页面没有重发。要设 `RMSCREEN_PERSIST_DIR` |
| `odd-pages.sh` | 空的、残缺的、带 `<script>` 的、带外链图片的、超长的页面：都有回执，超长的是 8 屏、截断 |
| `history.sh` | 待机页、12 份页面后的历史、上下滑、旧页面上的点按、重启后的历史和开关值、原生 checkbox 和 radio 的恢复 |
| `system.sh` | 链接、`data-run`、带 `data-action` 的链接、不合规的名字 |
| `autostart.sh reboot\|stop-start\|wait-stop\|fail\|off` | 开机自启，真的重启设备（先问用户）：重启后程序由服务带起、在线、回到原来那页，重启前由服务带起的程序关机时没启动 xochitl；服务带起的程序 `stop` 之后不再重试，`start` 照常；服务在等着接管时 `start` 不起第二个、`stop` 让它不再接管（`wait-stop` 用 `systemctl start rmscreen` 走同一段等待，不重启）；程序起不来时停在官方界面；`autostart off` 删干净、重启后停在官方界面。每次重启前等到 10 分钟内 xochitl 只启动过 1 次 |
| `wrapper.sh exit\|stop\|kill` | 包装脚本的一圈：各种结束方式后 xochitl 都回来 |
| `power-key.sh` | 经 `event0` 写真按键事件：按键后程序不卡、设备睡下去、RTC 闹钟叫醒、醒来那一下被忽略。自带 RTC 闹钟和保险定时器，在 `run.sh` 下跑 |
| `sleep.md` | 电源键休眠和唤醒的试验记录（不是脚本） |

`history.sh` 运行期间把设备临时指向一个新的屏名（这样 Server 上没有它的页面，才能看到待机页），结束时换回原来的 `config.json`。截图要用眼睛核对，脚本会说每张图上应该是什么。

### Wi-Fi 地址变了怎么办

用 USB 线连上设备，走 USB 的固定地址查新地址，再记下来：

```sh
device/bin/rmscreen-device host 10.11.99.1
device/bin/rmscreen-device ssh 'ip -4 addr show wlan0 | grep inet'
device/bin/rmscreen-device host <新地址>
```

## 设备上的文件

全部在 `/home/root/rmscreen/`，程序不写别的地方：

| 文件 | 是什么 |
| --- | --- |
| `rmscreen-screen` | 程序 |
| `fonts/` | 字体 |
| `config.json` | Server 地址和屏名 |
| `standby.html` | 待机页 |
| `history/` | 最近 10 份页面：每份一个 `<id>.html` 和一个 `<id>.json`（标题、收到的时间、看到第几屏、分了几屏、开关的值），`index.json` 记顺序和当前看的是哪一份。每个文件都是写好后一步换到位的 |
| `run.sh`、`dev.sh`、`env.sh`、`fonts.conf` | 启动脚本和环境 |
| `rmscreen.service` | 开机自启的服务配置；`autostart on` 把它拷到 `/etc/systemd/system/`，这是程序唯一会写到 `/home/root/rmscreen/` 以外的东西 |
| `start.log` | `rmscreen-device start` 启动脚本时的输出 |
| `rmscreen-screen.log` | 程序日志，超过 5 MB 时改名为 `.old` |
| `xochitl-times.log` | 每次停、启 xochitl 以及每次拒绝启动的记录 |
| `run.pid` | 包装脚本运行期间的进程号 |

## xochitl 启动次数的保护

官方界面 xochitl 的服务配置是 10 分钟内最多启动 4 次。超过一次，服务就算失败，接着 `remarkable-fail.service` 会让设备重启，刚升级过固件时还可能切回旧系统。

包装脚本 `run.sh` 每跑一圈，结束时都会启动一次 xochitl，所以它在两种情况下拒绝启动：

- 过去 10 分钟 xochitl 已启动 3 次（退出码 3）。等几分钟再试。
- xochitl 当前没在运行（退出码 4）。这通常说明别的程序占着屏幕，这时再启动 xochitl 会因为抢不到屏幕而失败，白白用掉一次启动次数。

程序无论怎么结束（点退出块、`rmscreen-device stop`、崩溃、被 kill），`run.sh` 都会先确认程序已经不在，再启动 xochitl。`run.sh` 自己被 `kill -9` 时没有机会恢复，xochitl 会一直停着，这时登上设备 `systemctl start xochitl`（先看一眼启动次数）。

**开机这条路的账。** systemd 自己的计数在内存里，每次开机从 0 开始：开机时 xochitl 启动 1 次；程序结束时 `run.sh` 再启动 1 次，一共 2 次，离上限 4 次还有 2 次的余量。关机时 `run.sh` 不启动 xochitl，不占次数。

`run.sh` 的计数不一样：它查的是日志，而日志存在设备上、跨重启保留，所以重启之前 10 分钟里的启动也算进去。10 分钟内连着重启三次，第三次开机时 `run.sh` 会拒绝，设备停在官方界面。这比 systemd 严，但也正好挡住「每次开机都出问题、设备反复重启」：最多再重启两次就停下来。连续验证重启时，每次重启前等到 10 分钟内只启动过 1 次（`e2e/autostart.sh` 会等）。

开发调试期间让 xochitl 一直停着，用 `start --dev` 启停程序，不消耗启动次数；只在收工时恢复一次。

## 已知限制

- 中文排版：Blitz 还是测试版。中文的两端对齐不生效，标点不挤压。
- `display: flex` 的链接没有下划线（Blitz 不把文字装饰传给弹性布局里的文字），行内的链接有。
- 排版和绘制在界面线程上同步做，换一页的那零点几秒里不响应触摸。
- 一份页面最多 8 屏，超出的截掉。
- 不跑 JavaScript，`<script>` 被忽略；外链图片不加载（只认 `data:` 和 `file:`）。
- 截图是 Qt 画出的内容，不等于面板上实际显示的样子。
- 几个 checkbox 用同一个名字时，`values` 里只有最后一个的状态（和原型一样，没有生成字符串数组）。
- 设备的时钟在刚开机、没联网时可能差好几年，`wss` 连接会因证书校验失败而连不上，自动重连会撑到时钟对上。证书校验没有关。
- 程序在跑时 xochitl 是停着的，官方的低电量提示和处理都不在。实测程序带着跑约 6.7 小时后电量降到 8%，由内核直接关机（「Battery critical capacity」），屏上没有提示。插上电源后设备自己开机；开机时电量太低又没插电，xochitl 会在程序接管之前自己关机。
- `run.sh` 按设备时钟数「最近 10 分钟」的 xochitl 启动次数。开机时时钟要是比实际早（比如电量耗尽过），以前所有的启动都算进去，`run.sh` 拒绝，那次开机停在官方界面；时钟在 xochitl 启动之后往后跳，跳之前的启动就数漏了，最多少数这一次开机里的一两次。都没有实际遇到过，没有做处理。

## 设备的一些事实

最早的手写小样（已删掉的 `spike/`）留下的记录里，仍然有用的几条：

- USB 连上 Mac 后，设备地址 `10.11.99.1`，Mac 这边是 `10.11.99.2`。设备睡着时 USB 网络会消失。
- 系统分区 `/` 很小（约 255 MB，剩余十几 MB），固件升级会整个替换它；我们的东西都放在 `/home/root/` 下（空间有几 GB）。
- 自带界面是 systemd 服务 `xochitl`。
- 输入设备：`/dev/input/event0` 电源键，`event1` 手写笔，`event2` 触摸。
- 墨水屏没有硬件显示控制器，刷新靠软件。旧固件上独立程序要自己驱动（小样用的是 `yobert/swtcon`，整屏刷一次约 2 秒）；新固件的官方 Qt Quick 墨水屏后端可以给第三方程序用，现在的程序就是用它。

## 固件升级后要验证什么

官方的 epaper 后端不开源，跟着固件走。我们只用了它公开的用法，但每次升级后要重新跑一遍：`push.sh`（三个测试页）、`tap.sh`、`history.sh`、`system.sh`，以及电源键的休眠和唤醒（`sleep.md` 里的步骤）。开了开机自启的话，再执行一次 `autostart on`（系统分区被换掉了），重启一次确认能自己回到程序。另外看一眼系统字体、`/lib/systemd/system-sleep/sleep-wifi.sh` 和 logind 的 `HandlePowerKey` 有没有变。建议在设备的设置里关掉自动更新。

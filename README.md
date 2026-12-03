# rmscreen: a reMarkable 2 as a second screen next to your computer

An agent on your computer (Claude Code, Codex, or any agent that can run commands) writes what it has gathered into one HTML page and pushes it to a reMarkable 2 with one command. The page shows up a fraction of a second later. Pages can have buttons and options; when you tap a button on the tablet, the agent that pushed the page gets a line of text and carries on. The tablet's own interface is not used while this runs.

To see what pages look like, open the four pages in `examples/`: the context behind a question, a daily report, a decision between options, and a long article. `examples/README.md` (in Chinese) explains them.

The other docs in this repository (`device/README.md`, `cli/README.md`, `server/README.md`, `protocol/README.md`, the skill) are in Chinese.

To get the code: `git clone https://github.com/fengliu222/rmscreen`

## Know this before you install

- **The Server has no login and no password.** Each screen gets a random 24-character screen name when you set it up, and that name is the only thing keeping others out: anyone who knows it can push pages to your tablet and can pretend to be the tablet and send a line into your agent. The name is stored in `~/.config/rmscreen/config.json`. `rmscreen` itself only ever shows its first 4 characters, but the full name appears in the output of `device/bin/rmscreen-device install`, `status` and `logs`, in the log lines a failed `start` prints, and in the logs of a local `wrangler dev`. Don't share that file, any address that contains the name, or output that contains it. The line sent into an agent is limited to one fixed-format line, and the skill tells agents to check it before acting, but the screen name is the only gate.
- **The tablet program takes over the screen.** The tablet's own interface is stopped while it runs, so you can't read or take notes on the tablet. Tap "退出" (Exit) at the right end of the status bar at the bottom, or run `device/bin/rmscreen-device stop` on the computer, to get the tablet's interface back. After the tablet restarts, the program does not start by itself unless you turn on starting at boot (off by default, see step 5).
- **Taps come back into the conversation by themselves only in Rex, and only verified with Claude Code.** Pushing pages works anywhere. For taps to arrive as a new message in the agent's conversation, the agent has to run in a [Rex](https://www.superlogical.com/rex/docs) terminal and report its state to Rex. Elsewhere, the agent has to wait for taps itself with `rmscreen wait`, with the limits described in [Using it outside Rex](#using-it-outside-rex).
- **Only one setup has been verified:** an Apple Silicon Mac on macOS 27.2, a reMarkable 2 on firmware 3.29.2.1, Apple `container` 1.2.0. Nobody has yet installed it from scratch on a new Mac and a tablet that never had it.

## Infrastructure

| What | What it does | What you need |
| --- | --- | --- |
| Cloudflare Workers and Durable Objects | The Server: relays pages and taps between the computer and the tablet. One Durable Object per screen, storing only the current page, the status text and the last 200 actions. It does not read page contents | A Cloudflare account; the Server is deployed to your own account |
| reMarkable's developer site | The toolchain (SDK, rm2 3.29.1.0) the tablet program is built with, downloaded from the official address | No account |
| GitHub, Docker Hub, rustup, crates.io, npm, PyPI | Downloads during the build: the Chinese font, the Linux image the build runs in, Rust and its crates, wrangler, fontTools (and Python 3.12, which uv fetches if needed) | No account |

Not needed: a reMarkable account or Connect subscription (the tablet program talks only to your own Server, never to reMarkable's cloud); your own domain (the account's `workers.dev` address is used); any secret or API key (the Server has none).

**The Cloudflare free plan is enough.** From Cloudflare's docs, checked on 2026-11-26:

- The Durable Objects pricing page (https://developers.cloudflare.com/durable-objects/platform/pricing/) says Durable Objects are available on the free plan, but only with the SQLite storage backend. `server/wrangler.jsonc` uses that backend (`new_sqlite_classes`).
- Free plan limits per day: Workers 100,000 requests (https://developers.cloudflare.com/workers/platform/pricing/); Durable Objects 100,000 requests, 13,000 GB-s of duration, 100,000 rows written. Past a limit, the pricing page says further operations of that type fail with an error until the daily reset (00:00 UTC); it doesn't describe any charge on the free plan.
- Incoming WebSocket messages count as one request per 20 messages. The tablet and the listener each send a WebSocket ping every 20 seconds; even if every ping counted, that is a few hundred requests a day.
- Every account comes with a `workers.dev` subdomain (https://developers.cloudflare.com/workers/configuration/routing/workers-dev/). If a new account hasn't set one yet, wrangler asks you to set one up during the first deploy (https://developers.cloudflare.com/workers/get-started/guide/). We have not gone through this on a new account.
- We found no official statement on whether a free account needs a credit card.

The Server has Cloudflare's logs turned on (`observability` in `server/wrangler.jsonc`). Request paths in those logs contain the screen name; only the account owner can see them.

## What you need

**Tablet**

- A reMarkable 2 on firmware 3.29.2.1, the only version verified. That is the version the tablet's settings show; `rmscreen-device host` prints the build number from `/etc/version` instead, which is `20261110104847` for 3.29.2.1. The program uses reMarkable's official e-paper backend for third-party programs and is built with the official rm2 3.29.1.0 SDK. Older firmware hasn't been tried and probably won't work; update in the tablet's settings first. No developer mode is needed: the reMarkable 2 doesn't have that step (the developer mode described on the community site remarkable.guide is for the Paper Pro family).
- Connected to Wi-Fi, on the same network as the Mac, and reachable from it.
- A USB cable, for the first login.
- Automatic updates turned off in the tablet's settings. The official e-paper backend changes with the firmware, so every update needs re-checking (see "固件升级后要验证什么" in `device/README.md`).

**Mac**

| What | Used for | How to get it |
| --- | --- | --- |
| Apple Silicon Mac, macOS 26 or later | Required by `container` | |
| Apple `container` | Builds the tablet program in a Linux container | Signed installer from https://github.com/apple/container/releases. After installing, run `container system start` once in your own terminal: the first time it asks whether to download the default Linux kernel; agree to download it |
| Bun (1.4.2 used) | Installs dependencies, compiles `rmscreen`, runs wrangler | https://bun.sh |
| jq (1.8.1 used) | `device/build.sh` reads the container's state with it | `brew install jq` |
| uv (0.9.26 used) | `device/fetch-fonts.sh` runs fontTools with it to build the Chinese font | https://docs.astral.sh/uv/ |
| wrangler | Deploys the Server | Nothing to install: after `bun install`, use `bunx wrangler` |

ssh, scp, curl and `plutil` come with macOS.

**Downloads and disk space:** the SDK installer is about 330 MB, the build image `python:3.12-bookworm` about 370 MB, the Chinese font about 50 MB (49 MB once merged), plus the Rust toolchain and crates. Inside the build container the installed SDK takes about 1.4 GB and Rust about 0.8 GB. The first build (new container, SDK, Rust, all crates) took 2 to 3 minutes on the author's Mac, not counting the SDK download.

**Things only you can do** (an agent can't; it will ask you when it gets there):

- Log in to Cloudflare in the browser (`bunx wrangler login`). Answer wrangler's questions during the first deploy if it asks any (a new account without a `workers.dev` subdomain, or a login with several accounts).
- Run `container system start` the first time and answer whether to download the kernel.
- Connect the tablet to Wi-Fi, check its firmware version, and turn off automatic updates, all in the tablet's settings.
- Plug in the USB cable, look up the root password on the tablet, and log in with it once to put your Mac's public key on the tablet (step 4 below).

## Let your agent install it

Open your coding agent in a checkout of this repository and send it this whole block:

```text
Please set up this repository so my reMarkable 2 becomes a second screen next to my computer.

Goal: the Server is deployed to my own Cloudflare account; the `rmscreen` command is installed on
this Mac and bound to that Server; the tablet program runs on my reMarkable 2 and is connected to
that Server; the skill is installed where my agents read skills.

How to go about it:
- Read README.md at the repository root first, including "Using it outside Rex". Then read
  server/README.md, cli/README.md, device/README.md and skill/rmscreen/SKILL.md as you need them
  (they are in Chinese). Follow the steps and commands in these docs; the scripts expect exactly
  the tools listed there, so don't substitute others or look for other ways from memory.
- First check "What you need" in the README. If something is missing, tell me what and how to
  install it, and wait until I have.
- Stop at each item under "Things only you can do" in the README: tell me what to do, and wait
  until I say it's done. When a command needs me to answer a question, write out the whole command
  so I can run it in my own terminal.
- Show me these first and wait for my OK:
  1. Before deploying, the account that `bunx wrangler whoami` prints, so I can confirm it's the
     one I want.
  2. The tablet's firmware version, which I read in the tablet's settings (`rmscreen-device host`
     prints a build number instead; the README says how they match). If it isn't 3.29.2.1, it is
     untested and I decide whether to go on.
  3. Before starting the tablet program the first time: the tablet's own interface will be
     stopped and our program takes over the screen; tapping "退出" (Exit) at the right end of the
     status bar, or `device/bin/rmscreen-device stop`, brings it back.
  4. If this Mac already has an rmscreen setup (~/.config/rmscreen/ exists, or the skill links
     exist), what is there, before you change any of it.
- If your sandbox blocks something this needs ("Agents in a sandbox" in the README lists it),
  tell me what to allow; don't move files elsewhere with RMSCREEN_HOME or RMSCREEN_CONFIG_DIR.
- One Mac manages one tablet. If I ask for a second one, stop and ask me first (the README says
  why under "Another Server, or several screens on one Server").

Rules for the tablet. Nothing on it can be fixed remotely once it goes wrong; I have to rescue
it by hand. So:
- Log in and copy files with `device/bin/rmscreen-device`: it keeps the tablet's host key in its
  own file, logs in with keys only, and slows down copies over USB. Its `ssh` subcommand runs any
  command, so with it only look things up (status, logs, addresses) and run the commands the docs
  give. Ask me before changing anything else outside /home/root/rmscreen/. If ssh says the host key
  doesn't match, tell me; don't delete or edit known_hosts.
- Don't write to the system partition (tiny, and a firmware update replaces it), and don't make
  the program start at boot in any way of your own. The only way is `rmscreen-device autostart
  on`, and only when I ask for it; first tell me what I'll see at boot and how to turn it off. It
  is built so the worst case is the tablet's own interface; the tablet must never be left without
  a usable interface. Don't disable or mask services, and ask me before rebooting the tablet.
- If the tablet's own interface (xochitl) is started more than 4 times within 10 minutes, the
  tablet reboots itself, and right after a firmware update it may fall back to the old system. So
  don't start and stop the program over and over. If `start` is refused, do what step 5 of the
  README says for that reason. Don't start xochitl yourself, and don't switch to `start --dev`
  (it never brings the tablet's interface back). Don't run the checks under "固件升级后要验证什么"
  in device/README.md: they stop xochitl and put the tablet to sleep.
- Don't put the tablet to sleep, and don't write to anything under /dev/input/. A fake power key
  press once put it to sleep where nothing could wake it remotely.
- Over USB (10.11.99.1) run only small commands: the first login, turning on Wi-Fi login, looking
  up the address. Copy files over Wi-Fi: heavy traffic over the USB cable hangs it until it is
  unplugged and plugged back in.

Privacy: the screen name (24 random characters) is the only thing protecting this screen. It is
in ~/.config/rmscreen/config.json and in some command output (the README lists which). Never put
it into commits, files in the repository, or messages; when you show me such output, keep only
its first 4 characters.

Check that it works:
1. `rmscreen info` says "设备：在线" (tablet online).
2. Work out from "Using it outside Rex" in the README how button taps will reach you here (are
   you in Rex, does your agent report its state to Rex, and are you the program in that pane?).
   Push `examples/03-decision.html`
   the way that case says; `displayed` in the output is true.
3. `rmscreen screenshot <a temp file>.png` and look at it: no text overflowing, no boxes in place
   of missing characters.
4. Ask me to tap a button on the tablet, and confirm you got it: either end your turn and the
   line starting with [rmscreen] arrives as a new message, or wait with
   `rmscreen wait --timeout <less than your command timeout>` and repeat on timeout.
5. The skill directory your agent reads (see "Where the skill is installed" in the README) has
   rmscreen/SKILL.md in it and you can read that file; and a new interactive shell (for example
   `zsh -ic 'command -v rmscreen'`) finds ~/.local/bin/rmscreen.
Then tell me how to use it day to day, what your environment means for taps coming back, how to
start the program again after the tablet restarts, and how to get back to the tablet's own
interface.

If something goes wrong, look in the README of that part first. Don't work around the rules
above or edit scripts to make a step pass. Looking at versions, logs and status is fine; before
installing software, changing shell or system settings, or doing something the docs don't
describe, ask me.
```

## Installing from scratch

These are the steps the agent follows; you can also do them yourself. Run every command at the repository root. Steps 1 to 3 don't need the tablet, so they can run while you get the tablet ready for step 4.

1. **Deploy the Server.** Log in to Cloudflare in the browser and check which account you are logged in to:

   ```sh
   bun install
   cd server && bunx wrangler login && bunx wrangler whoami
   ```

   Only when that is the account you want, deploy (still in `server/`):

   ```sh
   bunx wrangler deploy && cd ..
   ```

   It prints the address, `https://rmscreen.<subdomain>.workers.dev`; note it. wrangler asks questions in two cases: the account has no `workers.dev` subdomain yet, or your login has several accounts and it needs to know which one. An agent's terminal can't answer, so run the deploy in your own terminal then.

2. **Install the CLI and bind it to the Server.** `cli/install.sh` compiles `rmscreen` to `~/.local/bin/rmscreen`. If `~/.local/bin` is not on your `PATH`, the `rmscreen` command won't be found; add it to your shell config first (for example `export PATH="$HOME/.local/bin:$PATH"` in `~/.zshrc`). The first `setup` generates the random screen name. If `~/.config/rmscreen/config.json` already exists (rmscreen was set up on this Mac before), `setup` keeps the screen name in it and only changes the address:

   ```sh
   cli/install.sh
   rmscreen setup https://rmscreen.<subdomain>.workers.dev
   rmscreen info
   ```

   `setup` prints "已绑定 Server …" (Server bound) when it can reach the Server.

3. **Get the Chinese font and build the tablet program.** First check that `container system status` says `running`; if not, run `container system start` in your own terminal (the first time it asks about the kernel). `build.sh` starts the service itself when it isn't running, and that question would land in the agent's terminal.

   ```sh
   device/fetch-fonts.sh
   device/build.sh
   ```

   `fetch-fonts.sh` downloads about 50 MB and puts the merged font in `~/.cache/rmscreen/fonts/`. The first `build.sh` downloads the SDK installer (about 330 MB, kept in `~/.cache/rmscreen/`) and the build image, creates a container named `rmscreen-build`, and takes 2 to 3 minutes after the downloads. That is longer than some agents' default command timeout (Claude Code's is 2 minutes), so run it in the background or with a longer timeout. It ends by printing `device/out/rmscreen-screen`, a 32-bit ARM executable. The container keeps running afterwards so the next build is quick; `container stop rmscreen-build` stops it.

4. **Let the Mac log in to the tablet.** You do the first part yourself:

   1. Connect the tablet to Wi-Fi, check its firmware version in its settings, and plug it into the Mac with the USB cable.
   2. Find the root password on the tablet: Settings → Help → Copyrights and licenses, under "GPLv3 Compliance". (This is what the community site remarkable.guide says; the place may differ between firmware versions.)
   3. In your own terminal, log in once with that password and add your Mac's public key to `/home/root/.ssh/authorized_keys` on the tablet. Use the public key you already have in `~/.ssh/` (`id_ed25519.pub`, `id_rsa.pub`, …; the author's Mac only has an RSA key, so that is presumably the kind the tablet accepted), or create one with `ssh-keygen` if there is none. For example:

      ```sh
      cat ~/.ssh/id_rsa.pub | ssh root@10.11.99.1 'mkdir -p ~/.ssh && cat >> ~/.ssh/authorized_keys'
      ```

      `rmscreen-device` only logs in with keys and never asks for a password, so this has to be done before it.

   Then record the USB address, turn on login over Wi-Fi (off by default since firmware 3.20), look up the tablet's Wi-Fi address, and record that instead:

   ```sh
   device/bin/rmscreen-device host 10.11.99.1
   device/bin/rmscreen-device ssh 'rm-ssh-over-wlan on'
   device/bin/rmscreen-device ssh 'ip -4 addr show wlan0 | grep inet'
   device/bin/rmscreen-device host <the tablet's Wi-Fi address>
   ```

   `host` logs in once each time and prints "connected to …, firmware …" when it works. The tablet's host key is recorded in `~/.config/rmscreen/known_hosts`; `~/.ssh/known_hosts` is not touched.

5. **Install the program on the tablet and start it:**

   ```sh
   device/bin/rmscreen-device install
   device/bin/rmscreen-device start
   ```

   `install` copies the program, fonts and scripts to `/home/root/rmscreen/` over Wi-Fi; its output includes the full screen name. `start` stops the tablet's own interface and prints "running (pid …, run.sh)" when the program is up; the tablet shows the standby page "已连接，等待页面" (connected, waiting for a page). When `rmscreen info` says "设备：在线" (tablet online), everything is connected. If `start` prints a line beginning with `refused`, read it. "xochitl was started N times in the last 10 minutes": wait a few minutes and run `start` once more. "xochitl is not running": something else probably has the screen; an agent stops here and asks you, and you read "xochitl 启动次数的保护" in `device/README.md` before starting anything by hand.

   Optional, off by default: `device/bin/rmscreen-device autostart on` makes the tablet come back to the program by itself after it restarts. At boot the tablet's own interface comes up as usual (with its lock screen, if it has a passcode), and about 20 seconds later the program takes over, without waiting for the passcode. `autostart off` turns it off. It writes one service file and its link under `/etc/systemd/system/` and nothing else; a firmware update removes them, so turn it on again after an update. If anything goes wrong (the program can't start, it is refused, you tap "退出"), the tablet stays in its own interface and nothing retries. Details under "开机自动进入程序" in `device/README.md`.

6. **Install the skill.** This links `skill/rmscreen` to `~/.claude/skills/rmscreen`, `~/.codex/skills/rmscreen` and `~/.agents/skills/rmscreen`:

   ```sh
   skill/install.sh
   ```

   It prints "已链接 …" (linked) for each link it makes, and skips a directory that doesn't exist (printing "跳过 …：目录不存在") while still succeeding. If you use Claude Code, run `mkdir -p ~/.claude/skills` first; for Codex, `mkdir -p ~/.agents/skills`. An existing `rmscreen` link there is silently repointed to this checkout; a real directory of that name is left alone and the script stops with an error. The links point into this checkout, so run it again if you move or delete the checkout. For other agents see [Using it outside Rex](#using-it-outside-rex).

7. **Try it.** `rmscreen show examples/03-decision.html` pushes a page; tap "就这么定" (go with this) on the tablet, and the agent that pushed it gets a line `[rmscreen] 用户在第二块屏上点了「…」…` (the user tapped "…" on the second screen). Outside Rex, push with `REX_BLOCK= rmscreen show …` and get the tap with `rmscreen wait`.

## Using it day to day

- Tell your agent "put it on the screen" or similar; it writes a page following the skill and pushes it with `rmscreen show`. Tap a button on the tablet and a line `[rmscreen] 用户在第二块屏上点了「…」…` appears in that agent's conversation (in Rex), and it carries on.
- On the tablet: swipe left or right, or tap the left or right edge, to turn screens within a page; swipe up or down to move between the last 10 pages. Press the power button once to blank the screen and put the tablet to sleep; press it again to wake it and reconnect. Tap "退出" (Exit) at the right end of the status bar to get back to the tablet's own interface.
- Start and stop the tablet program with `device/bin/rmscreen-device start`, `stop`, `status`. After the tablet restarts, run `start` once, unless starting at boot is on (`rmscreen-device autostart status`). If the tablet's Wi-Fi address changes, find the new one as described under "Wi-Fi 地址变了怎么办" in `device/README.md`.
- Links on a page open in the computer's default browser when tapped (https only). Commands you want to run on the computer with one tap are registered under `commands` in `~/.config/rmscreen/config.json` (see `cli/README.md`).
- Every page pushed is saved under `~/.local/share/rmscreen/history/`.

## Using it outside Rex

[Rex](https://www.superlogical.com/rex/docs) is a terminal and multiplexer made by Superlogical ("the multiplexer for all work"). It is in beta. Its installation page (https://www.superlogical.com/rex/docs/installation, checked 2026-11-26) says the macOS application and the Linux, FreeBSD and Windows server are available to all testers; for macOS, invites go out to their mailing list ("Get an invite"), and testers log in with Discord to download. Everything below that says "verified" was run on 2026-11-26 against a local `wrangler dev` and `server/scripts/fake-device.mjs`, or in the CLI's integration tests (`cli/e2e/run.ts`); everything else is worked out from the code and has not been tried.

**What doesn't depend on Rex:**

- Pushing to the screen: `rmscreen show`, `status`, `screenshot` work from any agent that can run commands and reach the network.
- Links and `data-run` on a page: when tapped, the background listener on this Mac opens the link or runs the registered command itself, without involving any agent window. It only needs the page to have been pushed from this Mac.

**What does: taps on `data-action` buttons coming back.** When an agent pushes a page, `rmscreen show` records the Rex pane it ran in (the `REX_BLOCK` environment variable, empty outside Rex). When a button on that page is tapped, the listener types the line into that pane and presses Enter, but only when all of these hold:

- the pane still exists;
- the program in it reports its state to Rex (Rex's [Program Status Protocol](https://www.superlogical.com/rex/docs/build/program-status), OSC 7501), and its last report is not working or blocked;
- the program that sent that report is the pane's foreground process (so a shell left behind after the agent exited never gets the line typed as a command).

If the pane is busy, the listener checks again every 3 seconds and gives up after 10 minutes. The line goes to whatever program is in the foreground of the pane where `show` ran. An agent that runs in a pane it doesn't own (a subagent or background task started by another agent, a command running inside someone else's pane) would have its taps typed into the other agent's conversation; it should push with `REX_BLOCK=` and use `rmscreen wait` like the cases below. To see what Rex has recorded for a pane, run `rex block call -s "$REX_BLOCK" -b "$REX_BLOCK" program_status` (the listener reads the same thing). The cases:

| Where the agent runs | What happens to button taps | What to do |
| --- | --- | --- |
| Claude Code in a Rex terminal | Arrives as a new message once the agent is idle (verified, including on a real tablet) | Nothing |
| Another agent in a Rex terminal (for example Codex's command-line version) | If it doesn't report its state to Rex, the listener treats the pane as busy and gives up after 10 minutes (the "no status" case is verified in the CLI tests; whether Codex reports its state was not checked). `rmscreen wait` can't pick these up either: it only takes taps from pages pushed outside Rex | Push with `REX_BLOCK= rmscreen show page.html` and use `rmscreen wait` |
| Any other terminal | `REX_BLOCK` is empty, so taps are kept in `~/.local/state/rmscreen/pending/` | `rmscreen wait` (verified) |
| Apps without a terminal pane: desktop apps, editor extensions (for example Claude Code's desktop app or IDE extensions, the Codex app) | Same as "any other terminal" | `rmscreen wait`, if the app lets the agent run a command for a while. Not tried |

**What waiting with `rmscreen wait` costs you** (each point checked against `cli/src/listen.ts`; the first three verified with the fake tablet):

- The agent has to sit in `rmscreen wait` while you decide. During that time its turn is taken up, and you can't talk to it.
- Each wait is limited by the timeout of the agent's command tool (Claude Code's default is 2 minutes), so the skill tells it to wait in rounds of less than that (`rmscreen wait --timeout 100`) and wait again.
- Once the agent ends its turn, nobody is waiting. A tap you make after that is kept in `pending/` with no time limit, and nothing wakes the agent: it only sees the tap when it next runs `rmscreen wait`, usually after you next say something to it.
- `rmscreen wait` takes the oldest tap nobody has taken, from any page and any agent on this Mac. If several agents share one screen this way, one can take a tap meant for another. The skill tells agents to check that the page id is one they pushed.

**Agents in a sandbox.** Installing needs network access (Cloudflare, GitHub, Docker Hub, rustup, crates.io, npm, PyPI), ssh to the tablet on your local network, and write access to `~/.config/rmscreen/`, `~/.cache/rmscreen/` and `~/.local/`. Day to day, agents need network access to the Server, write access to `~/.config/rmscreen/`, `~/.local/state/rmscreen/` and `~/.local/share/rmscreen/`, and must be allowed to leave a background process running: `rmscreen show` and `rmscreen wait` start the listener in the background when it isn't running. If the sandbox kills it when the command ends, taps are not received until the next `show` or `wait` starts it again; it then catches up from where it left off (the Server keeps the last 200 actions). Not tried.

**Where the skill is installed.** `skill/install.sh` links it to `~/.claude/skills/`, `~/.codex/skills/` and `~/.agents/skills/`, each only if that directory exists. Claude Code's docs (https://code.claude.com/docs/en/skills) list `~/.claude/skills/` as the place for personal skills; they don't say whether the desktop app and IDE extensions read it. For Codex, two directories are in use: `~/.codex/skills/` (the author's Codex setup keeps its skills there) and `$HOME/.agents/skills`. Codex's skills docs (https://developers.openai.com/codex/skills and https://developers.openai.com/codex/skills/create-skill; on 2026-11-26 both redirect to https://learn.chatgpt.com/docs/build-skills) list `$HOME/.agents/skills` as the user-level location and say Codex follows symlinked skill folders. The script links both, so either works. Those docs say skills are available in the ChatGPT desktop app, Codex CLI and IDE extension, but not whether all of them read the same directory. If your agent doesn't pick up the skill, link `skill/rmscreen` into the directory your agent reads, or ask it to read `skill/rmscreen/SKILL.md` before using the screen.

## The parts and how data flows

```text
  Computer (Mac)                               Cloudflare                      reMarkable 2
 ┌──────────────────────────────┐          ┌─────────────────────┐        ┌───────────────────────┐
 │ agent reads skill/rmscreen   │          │ server/             │        │ device/               │
 │   writes an HTML page        │          │ Worker + Durable    │        │ rmscreen-screen       │
 │        │                     │  HTTPS   │ Object (one per     │  wss   │ Blitz lays it out,    │
 │ rmscreen show page.html ─────┼─────────►│ screen): keeps the  │───────►│ the official e-paper  │
 │ (cli/)                       │          │ current page        │        │ backend draws it      │
 │                              │  wss     │ numbers and keeps   │  wss   │ you tap a button:     │
 │ rmscreen listen (background)◄┼──────────┤ recent actions ◄────┼────────┤ it reports an action  │
 │   finds the Rex pane that    │          └─────────────────────┘        └───────────────────────┘
 │   pushed the page and types  │
 │   one line into it           │
 └──────────────────────────────┘
```

| Directory | What it is | Docs (in Chinese) |
| --- | --- | --- |
| `protocol/` | The messages between the three sides: HTTP endpoints, WebSocket messages, limits | `protocol/README.md` |
| `server/` | The Cloudflare Worker; relays only, doesn't read pages | `server/README.md` |
| `cli/` | The `rmscreen` command and its background listener | `cli/README.md` |
| `device/` | The program on the tablet, and the scripts on the Mac that build and manage it | `device/README.md` |
| `skill/` | What agents read: when to use the screen, how to write pages | `skill/rmscreen/SKILL.md` |
| `examples/` | Four example pages, written by an agent that had only read the skill | `examples/README.md` |
| `e2e/` | End-to-end tests against a real tablet and the deployed Server | `e2e/README.md` |

## Another Server, or several screens on one Server

To switch Servers: deploy the new one (step 1), run `rmscreen setup <new address>`, then `device/bin/rmscreen-device install` to write the new address to the tablet, and `stop` then `start` so the program uses it. The screen name stays the same.

One Server can serve several people, each with their own Mac and tablet: everyone who runs `setup` on their own Mac gets their own screen name, and the screens don't see each other. The person who deployed the Server can see all screen names in Cloudflare's logs.

One Mac manages one tablet. The Mac keeps one screen name, one tablet address and one tablet host key, so a second tablet set up from the same Mac would overwrite the first one's address, fail the host key check, and, sharing the screen name, keep knocking the first tablet offline. Using two tablets from one Mac is not supported.

## Known limitations and risks

1. **Blitz is still in beta.** Known: justified text doesn't work for Chinese, and punctuation isn't compressed; tables with `border-collapse: collapse` draw no cell borders; links with `display: flex` have no underline; a page just a little taller than one screen gets an extra blank screen; a screen break can cut through a bordered button or card. How pages work around these is in `skill/rmscreen/page-guide.md`.
2. **The official e-paper backend is closed source and changes with the firmware.** Only its public interface is used, but every firmware update needs re-checking. Turn off the tablet's automatic updates.
3. **The tablet's own interface may start at most 4 times in 10 minutes**; one more and the tablet reboots itself. `run.sh` guards against this; see "xochitl 启动次数的保护" in `device/README.md`. Its count includes starts before a reboot, so with starting at boot on, the third boot within 10 minutes stays in the tablet's own interface.
4. **Starting at boot has been tried with `systemctl reboot` and once after the battery ran out** (the tablet switched itself on when plugged in), not yet with holding the power button to switch off and on. A firmware update removes it (see step 5). While the program runs, the tablet's own low-battery warning is not running either: the tablet switches off at about 8% without a warning on the screen.
5. **Heavy traffic over the USB cable hangs it** until it is unplugged and plugged back in. Installing the program and copying the font go over Wi-Fi.
6. **Sleep and wake.** Pressing the power button to sleep, and again to wake and reconnect, is implemented; waking with a real button press needs more people to try it. During development the tablet once went to sleep and needed someone to press the power button; what happened is in `device/e2e/sleep.md`.
7. **The Server has no login and no password**; the screen name is the only gate (see "Know this before you install"). Links and registered commands only run if they were on the page when it was pushed; the skill tells agents to check that the page id and action name in the line are ones they wrote.
8. **The tablet's built-in crash reporter collects crash records of our program** and may upload them to reMarkable.
9. **Idle connections can be dropped silently.** A WebSocket connection with no traffic can be cut after a few minutes without either side being told. The tablet and the listener both ping regularly and reconnect when they hear nothing for too long (`device/README.md`, `cli/README.md`); `rmscreen info` says so when the listener hasn't confirmed its connection for too long.

## License

The code in this repository is under the MIT License; see `LICENSE`.

The four fonts in `device/assets/fonts/` are not ours: they are Noto fonts under the SIL Open Font License 1.1. `device/assets/fonts/README.md` lists each one with its copyright and where it came from, and `device/assets/fonts/OFL.txt` has the license text.

Things downloaded during the build (the reMarkable SDK, the Chinese font, the Rust toolchain, Blitz and the other Rust crates, npm and PyPI packages, the build image) are not in this repository. Each has its own license and is downloaded from its official source.

This project is not affiliated with reMarkable AS and is not an official reMarkable product.

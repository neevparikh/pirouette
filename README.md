# pirouette

Run long-lived [pi](https://github.com/badlogic/pi-mono/tree/main/packages/coding-agent)
coding agents on a host you already have, with a web dashboard for talking
to them and a CLI (`pru`) for managing the box.

You point pirouette at one or more SSH-reachable Linux hosts. It installs
itself over SSH and runs a pool of pi agents inside a tmux session. Each
agent gets its own git worktree so they can work on different branches in
parallel.

## What this is

- **Bring-your-own host.** Pirouette doesn't provision or own infrastructure.
  You give it an SSH alias to a host you already manage — a METR k8s devpod,
  a long-running VM, a dev container, your team's shared researcher box — and
  it installs itself there over SSH. No cloud API calls.
- **Single-user.** Designed for one person. No multi-user features, no public
  access path.
- **Long-running.** Agents survive SSH disconnects, browser refreshes, and
  host restarts (state lives on a persistent volume you point pirouette at).
- **Pi-native.** Uses [pi-coding-agent](https://github.com/badlogic/pi-mono)
  directly — same session format, same extensions, same provider plumbing.
- **Web + CLI.** Browser dashboard for chatting; `pru` for setup, shelling
  in, viewing logs, shipping local changes.
- **Multi-host.** One config file describes every host under `[hosts.<name>]`;
  target one at a time with `--host <name>`.

## What this isn't

- **Not a multi-tenant service.** Anyone who can reach the dashboard's port
  has full shell access on the host (the agents have bash/edit/write tools by
  design). The perimeter is the SSH tunnel (or your tailnet ACL). See
  [Trust model](#trust-model).
- **Not yet authenticated** at the application layer.
- **Not an `eval`-style harness.** No sandboxing of agent actions beyond what
  the host itself provides.

## Install

```bash
npm install -g @neevparikh/pirouette   # provides both `pirouette` and `pru`
```

## Requirements for a host

Any host you target needs:

- `node` + `npm`
- `git`, `tmux`, `curl`, an OpenSSH server
- a non-root user with passwordless `sudo`
- a persistent directory (survives host recreate) for pirouette's state
- swap configured — see [Swap and OOM protection](#swap-and-oom-protection)
- (optional) `yadm` for dotfiles

You also need an `~/.ssh/config` entry for the host so `ssh <alias>` works.

### Swap and OOM protection

Agent processes are long-lived and can balloon to tens of gigabytes — one run
that loads a large dataset or drags a big context around can approach the
host's physical RAM. On a host with **no swap** the kernel has no way to
degrade gracefully: the OOM killer picks a victim by score, and that is not
reliably the process that is actually at fault. It can reap `tailscaled` or
`sshd` first, which removes your way onto the box while the runaway agent
keeps running — leaving an out-of-band reboot as the only way back in.

So a pirouette host wants two things.

**1. Swap, as an emergency buffer.** Enough to absorb one runaway agent;
16–32GB is a reasonable range on a 32GB host. A swapfile is fine — no
repartitioning, and it can be added and activated **without a reboot**:

```bash
sudo fallocate -l 32G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab   # persist
```

Keep `vm.swappiness` low so the host only dips into swap under real pressure
instead of trading away page cache during normal work:

```bash
echo 'vm.swappiness=10' | sudo tee /etc/sysctl.d/60-pirouette-swap.conf
sudo sysctl -p /etc/sysctl.d/60-pirouette-swap.conf
```

Swap here turns a hard kill into a slowdown you can notice and act on. It is
not extra RAM, and a host deep into swap is a host to investigate.

**2. Protect the daemons that get you onto the box.** Give the SSH server and
Tailscale a strongly negative OOM score, so under memory pressure the kernel
takes the agent and not your access:

```bash
for svc in tailscaled ssh; do
  sudo mkdir -p "/etc/systemd/system/$svc.service.d"
  printf '[Service]\nOOMScoreAdjust=-1000\n' |
    sudo tee "/etc/systemd/system/$svc.service.d/oom.conf"
done
sudo systemctl daemon-reload
sudo systemctl restart tailscaled ssh
```

`-1000` makes a process effectively ineligible for the OOM killer, so the
agent is reaped first and the host stays reachable.

Verify all of it with `swapon --show`, `free -h`, and
`systemctl show tailscaled -p OOMScoreAdjust`. A pirouette host that reports
nothing for `swapon --show` is one runaway agent away from going dark.

## Quick start

1. Make sure you can reach the host: an `~/.ssh/config` entry with `HostName`,
   `User`, etc., and `ssh gpu echo ok` succeeds.

2. Write `~/.pirouette/config.toml`:

   ```toml
   default_host = "gpu"

   [defaults]
   npm_package   = "@neevparikh/pirouette@latest"
   default_model = "anthropic/claude-sonnet-4-5"

   [hosts.gpu]
   ssh_alias       = "gpu"            # entry in ~/.ssh/config
   user            = "you"            # SSH login user
   persistent_root = "/data"          # mount-point of the persistent volume
   # data_dir      = ""               # optional; default ${persistent_root}/pirouette/data
   # home_dir      = ""               # optional; default ${persistent_root}/home/${user}

   [hosts.gpu.tailscale]
   enabled  = true                    # bridge the dashboard onto your tailnet
   hostname = "pirouette-gpu"

   [defaults.dotfiles]                # optional
   clone_url           = "git@github.com:you/dotfiles.git"
   authorized_keys_url = "https://github.com/you.keys"
   ```

3. Set it up:

   ```bash
   pru setup        # upload bootstrap, run it (install + tmux server), push secrets
   ```

   `pru setup` uploads a bootstrap script over SSH that migrates `$HOME` onto
   the persistent volume, clones dotfiles, installs the pirouette package,
   starts the server in tmux, and (if enabled) brings up Tailscale. It's
   idempotent — safe to re-run.

If Tailscale is enabled, setup prints an `https://<host>.<tailnet>.ts.net`
URL; drop it into `hosts.gpu.public_url`. Otherwise reach the dashboard via
an SSH tunnel (the server binds `127.0.0.1` on the host):

```bash
ssh -fN -L 7777:localhost:7777 gpu
export PIROUETTE_URL=http://localhost:7777
```

Day-to-day:

```bash
pru open          # open the dashboard URL in your browser
pru ssh           # shell into the host
pru status        # SSH probe + server health
pru logs -f       # tail server logs
pru sync          # rebuild locally -> install on host -> restart server
pru sync --npm    # upgrade to the latest published package
pru sync --secrets   # re-push laptop auth state
pru teardown      # kill the pirouette tmux session (host stays up)
pru destroy       # clear local state (use --delete-data to also rm the persistent dirs)
```

### Targeting multiple hosts

Add more `[hosts.<name>]` blocks and select per-invocation:

```bash
pru --host gpu status
pru --host ec2 logs -f
```

If `--host` is omitted, pirouette uses `default_host`, or the sole host if
only one is defined.

### Adopting an already-set-up host (e.g. a dev container)

If a host is already laid out the way you want — most commonly a Docker
container whose `$HOME` is a bind-mount rather than a symlink pirouette
should move — set `adopt` and (for containers behind a port-map or a
host-level `tailscale serve`) `bind_host`:

```toml
[hosts.ec2]
ssh_alias       = "pirouette-container"   # the alias that lands in the container
user            = "neev"
persistent_root = "/data"
data_dir        = "/data"                 # reuse existing data in place
home_dir        = "/home/neev"            # the container's bind-mounted home
bind_host       = "0.0.0.0"               # keep docker -p / tailscale-serve working
adopt           = true                    # skip the home-migration on setup
public_url      = "https://pirouette-neev.<tailnet>.ts.net"
```

With `adopt = true`, `pru setup` skips the `$HOME` migration. Setup is
idempotent and **non-disruptive**: it won't reinstall pirouette if it's
already present, and won't restart the tmux server if it's already running —
so it's safe to run against a box that's already serving, but it also won't
*apply* a new version or changed config on its own. Use `pru sync` (local
build) or `pru sync --npm` (published) to upgrade + restart a running host.

> Container note: if you reach the box through a docker `-p` mapping or a
> host-level `tailscale serve`, set `bind_host = "0.0.0.0"` — otherwise a
> `pru sync` restart rebinds the server to loopback and the dashboard goes
> dark. `pru setup` warns when `adopt` is set but `bind_host` is loopback.

## Quick start (local dev)

For developing pirouette itself, or running agents locally without a remote
host:

```bash
pirouette server                # binds 127.0.0.1:7777
open http://localhost:7777
```

Local mode runs the server process directly. Set
`PIROUETTE_URL=http://localhost:7777` in the same shell so the CLI talks to
your local server.

## Configuration

Pirouette reads TOML from three places, in order (later wins):

1. Built-in defaults
2. `./pirouette.toml` (packaged with the tool; generic defaults only)
3. `~/.pirouette/config.toml` (your hosts + per-user overrides; not checked in)

`pru config show` prints the effective merged config; `pru config edit` opens
your override file in `$EDITOR`.

### Schema

| key | scope | what it is |
|---|---|---|
| `default_host` | top-level | Host used when `--host` isn't passed |
| `defaults.npm_package` | defaults | npm spec installed on the host (required) |
| `defaults.default_model` | defaults | Model used when none is specified |
| `defaults.default_thinking_level` | defaults | `off`/`minimal`/`low`/`medium`/`high` |
| `defaults.port` | defaults | Server port (default 7777) |
| `defaults.bind_host` | defaults | Server bind address (default `127.0.0.1`) |
| `defaults.dotfiles.clone_url` | defaults | `yadm clone` URL (optional) |
| `defaults.dotfiles.authorized_keys_url` | defaults | authorized_keys URL (optional) |
| `defaults.compaction.auto_compact_at` | defaults | Compact at this fraction of the context window (0 = pi's default) |
| `defaults.compaction.auto_compact_models` | defaults | Model globs the fallback threshold applies to (empty = all) |
| `defaults.compaction.rules` | defaults | Ordered per-model overrides with `models` globs and `auto_compact_at` |
| `defaults.compaction.keep_recent_tokens` | defaults | Tokens kept verbatim after a compaction (0 = a quarter of the threshold) |
| `defaults.bash_timeout.default_seconds` | defaults | Deadline on an agent `bash` call that doesn't ask for one (default 30, 0 = unbounded) |
| `defaults.bash_timeout.max_seconds` | defaults | Cap on an explicit `timeout` (default 600, 0 = uncapped) |
| `defaults.bash_wait.max_foreground_seconds` | defaults | Refuse an agent `bash` command that would wait this long or longer in the foreground (default 5, 0 = off) |
| `defaults.bash_background.auto_on_message` | defaults | Move an agent's running `bash` commands to the background when you message it (default true) |
| `defaults.bash_background.grace_seconds` | defaults | Only for commands that have run at least this long (default 5) |
| `defaults.host_commands` | defaults | Array of tables (`name`, `command`, optional `description`, `timeout_seconds`): shell commands the dashboard's **host** button can run on the host. See [Running a login from the dashboard](#running-a-login-from-the-dashboard) |
| `hosts.<name>.ssh_alias` | host | `~/.ssh/config` alias (required) |
| `hosts.<name>.user` | host | SSH login user (required) |
| `hosts.<name>.persistent_root` | host | Mount-point of the persistent volume (required) |
| `hosts.<name>.data_dir` | host | Override `$PIROUETTE_DATA_DIR` |
| `hosts.<name>.home_dir` | host | Override `$HOME` target |
| `hosts.<name>.bind_host` | host | Override `defaults.bind_host` |
| `hosts.<name>.adopt` | host | Skip the home-migration on setup |
| `hosts.<name>.public_url` | host | Dashboard URL (API base / `pru open`) |
| `hosts.<name>.allowed_hosts` | host | Extra `Host`/`Origin` header values |
| `hosts.<name>.tailscale.*` | host | Tailscale bring-up (see below) |

Any `defaults` scalar (`npm_package`, `default_model`, `port`, ...) can be
overridden inside a `[hosts.<name>]` block. `[defaults.dotfiles]` can be
overridden per host under `[hosts.<name>.dotfiles]`.

## Commands

### Agents

| command | purpose |
|---|---|
| `pru launch <name>` | Create a new pi agent (`--project`, `--model`, `--thinking` optional; `--message` / `--message-file` briefs it in the same call; `--under <agent>` nests it under another agent) |
| `pru list` | List all agents and their state (`--archived` includes archived ones) |
| `pru send <agent> <msg>` | Send a message to an agent (`--message-file`, `--follow-up`, `--attach <file>` (repeatable); from inside an agent it's signed as that agent, `--as-user` to opt out) |
| `pru notify <msg>` | Raise a desktop notification in open dashboards (`--title`, `--url` opens on click, `--agent`; defaults to self) |
| `pru watch pr\|cmd\|until\|timer …` | Wake an agent with a message when a PR's checks/reviews land, a background command exits, a condition comes true, or a timer runs out (`--note`, `--agent`, `--timeout`; `pru watch ls`, `pru watch rm <id>`) |
| `pru interrupt <agent>` | Cancel the agent's current turn; the session stays alive |
| `pru bg <agent>` | Move the agent's running `bash` commands to the background; they keep running and the agent is told when they exit |
| `pru compact [agent]` | Compact an agent's context in place, after its current turn (`--instructions`, `--message`, `--no-continue`, `--now`; defaults to self) |
| `pru handoff [agent]` | Replace an agent with a fresh one in the same worktree (defaults to self) |
| `pru rename <agent> <name>` | Rename a chat (display name only; one argument renames self) |
| `pru reparent <agent...>` | Nest chats under another agent in the chat list (`--under <agent>`, defaults to self; `--top` for the top level) |
| `pru archive [agent]` | Hide a finished chat from the chat list (`--stop` also stops it; defaults to self) |
| `pru unarchive [agent]` | Bring an archived chat back into the chat list |
| `pru stop <agent>` | Stop an agent (keeps its state) |
| `pru rm <agent>` | Remove an agent; `--all` also deletes its worktree + session files |
| `pru status` | Show host + server health |

You can also create agents from the web UI by typing `@<newname> message`
in the input bar. Type just `@ message` (an `@` followed by a space) and the
new chat's model — the same one it will run on (`PIROUETTE_DEFAULT_MODEL`) —
names it from your message, e.g. `fix-flaky-login-test`. If the model can't
answer, the name falls back to the first few words of the message.

**Renaming a chat.** A chat gets its name before anyone knows what the work
will become, and the name you want ("pr-42") usually only exists later. Click
the chat name in the header, hit the ✎ next to it in the sidebar, or run
`/rename <new name>`; from a shell it's `pru rename <agent> <new-name>`, and
`pru rename <new-name>` renames the chat you're running inside. The rename is
display-only: the agent id, its git worktree, its branch and its session
files keep the slug they were created with, so renaming mid-turn disturbs
nothing. Names aren't unique across projects — if a name matches two chats,
commands that take an agent reference ask you to use the id.

**Archiving a chat.** Work finishes long before anyone wants to delete it:
the branch is merged, but the transcript is still the record of how it got
there. Archiving hides a chat from the dashboard's chat list (and from
`pru list`) without touching anything else — the agent, its worktree, its
branch and its session files all stay exactly as they are, and the
transcript stays readable behind the dashboard's *show archived* toggle.

Archiving a chat also archives every chat nested under it in the chat list,
to any depth, whichever project they are in. `--stop` stops all of them.
Unarchiving brings back only the chat you name.

```bash
pru archive <agent>          # tuck it away; the agent keeps running
pru archive <agent> --stop   # ...and stop it, the usual "I'm done here"
pru archive                  # archive the chat you're running inside
pru list --archived          # see what's in there
pru unarchive <agent>        # put it back
```

Archiving is reversible and lossless, so it's the safe half of `pru rm`:
reach for it whenever you're tempted to delete a chat you might still want
to read. Handoff archives the outgoing chat for you, and a chat comes back
out of the archive by itself if you send it a message.

**Interrupting a turn.** Just like pi's TUI, <kbd>Esc</kbd> in the dashboard
aborts whatever the selected agent is doing right now — the in-flight LLM
call, a running tool, a compaction, a `!bash` run — without tearing the
session down. Any queued steering / follow-up messages are dropped and put
back in the composer so you can edit and resend them.
<kbd>Cmd</kbd>+<kbd>.</kbd> / <kbd>Ctrl</kbd>+<kbd>.</kbd>, the header's
`interrupt esc` pill and `/interrupt` all do the same thing, as does
`pru interrupt <agent>`. Use `stop` (not Escape) when you want the agent
actually shut down; `resume` brings it back.

Escape yields to anything with a better claim on the key first: an open
modal, the `@mention` / `/command` autocomplete, a mobile drawer or picker,
and — with vim mode on — leaving insert mode. From normal mode a second
Escape interrupts.

**When Escape never arrives.** Browser extensions that add modal editing
(Vimium, Surfingkeys, Vim Vixen) bind <kbd>Esc</kbd> to "leave insert
mode": they blur the focused field and swallow the key at window-capture,
which is earlier than any listener a page is allowed to register. The
symptom is an Escape that does nothing except take the caret out of the
composer — followed by a *second* Escape that works, because by then focus
is on the body and the extension is no longer in insert mode.

<kbd>Cmd</kbd>+<kbd>.</kbd> / <kbd>Ctrl</kbd>+<kbd>.</kbd> interrupts too,
and those extensions pass modified keys straight through. (Excluding the
dashboard's URL in the extension's settings restores single-press Escape,
if you'd rather.)

The browser console says which case you're in:

```js
__pirouetteEsc   // one entry per interrupt keypress that reached the page
// [{ key: "Escape", action: "defer", reason: "vim-insert-mode", focus: "message-input", ... }]
```

An entry with a `reason` means the dashboard decided and the reason says
why; an empty array means the press never arrived at all. A `focus: ""` on
the *next* press is the tell for the blur-and-swallow behaviour above.
`defaultPrevented: true` means something outside the page claimed the key
but let it through — the dashboard interrupts anyway.

**When pasted or dictated text doesn't arrive.** Tools that insert text
for you (dictation apps, password managers, clipboard managers) mostly do it
by putting the text on the clipboard and sending <kbd>Cmd</kbd>+<kbd>V</kbd>.
When nothing appears in the message box, type `/inputlog`: it fills the box
with a record of the pastes, shortcut chords, edits, focus changes and long
page stalls the dashboard saw recently, which you can send to an agent with
a note on what happened and when.

```
14:02:11.530 keydown target=#message-input key=Cmd+V agent=running
14:02:11.534 paste target=#message-input types=text/plain textLen=212 files=0 agent=running
14:02:11.536 input target=#message-input inputType=insertFromPaste agent=running
```

No `keydown` or `paste` line at the time it failed means the page was never
sent one. A `paste` with `prevented=true`, an unexpected `textLen`, a
`target` other than `#message-input`, or a `stall` just before it each
point somewhere different. The record holds event types, lengths and
timings only, never the text: typing is counted rather than listed, and a
key is named only when pressed with <kbd>Cmd</kbd> or <kbd>Ctrl</kbd>. It
lives in the page (`__pirouetteInput` in the console), covers every chat,
and is lost on reload.

### Tool calls in chat

Tool inputs and outputs show up to eight lines by default. **Show all**
expands a long command, file, diff, checklist, or result; **Show less** folds
it back without discarding the remaining content. Long lines scroll
horizontally. Commands, JSON, and supported source files use theme-aware
syntax highlighting; logs and unknown file types stay plain text.

Each tool has an explicit **Running**, **Completed**, or **Failed** label.
Running tools include a spinner (static with reduced-motion preferences).
A call without a known result or live execution is labelled **No result**,
not assumed successful. Input and output expansion are independent.

Long user messages and thinking traces also default to an eight-line preview,
measured after wrapping so a pasted paragraph stays compact on mobile.
Thinking renders Markdown both during streaming and after completion.

### MCP servers

Agents use the [MCP](https://modelcontextprotocol.io) servers configured in
`~/.pi/agent/mcp.json` on the host, in the same format the pi CLI reads.
Add and sign in to servers there with `pi mcp add` and `pi mcp login`; an
agent picks up the file when its session starts.

By default an agent reaches a server's tools from `codemode` scripts. A
server's `exposure` (and `toolExposure`) can instead declare its tools to
the model directly (`direct`) or load them on demand through `tool_search`
(`deferred`).

Each agent has its own connections, opened when it is first prompted after
the server starts, so idle agents hold none. A stdio server is started once
per agent and stopped when that agent stops, so one agent stopping or
restarting does not disturb another's tools.

Only the host's `mcp.json` is read. A `.pi/mcp.json` in an agent's worktree
is ignored: a stdio server is a command that runs without the agent asking
for it, and a repository an agent has checked out should not get to choose
one. Codemode scripts do not get pi's model catalog.

### Attaching files

Click **attach** next to **send**, drop files on the input bar, or paste
them. Small PNG/JPEG/WebP/GIF images go to the model inline, as when you
paste a screenshot. Any other file (and any image over 5 MB) is uploaded
to the host at `<data_dir>/uploads/<date>/`, and its path is added to the
end of your message so the agent can read it with its tools. Uploads are
capped at 100 MB each, and they live outside every worktree, so they never
show up in `git status`. From a shell, `pru send <agent> "msg" --attach
report.pdf` does the same.

Text pasted with base64 images in it, such as Markdown copied from Google
Docs, goes in without the base64. Each `data:image/...;base64,...` URL is
replaced by a file name like `pasted-image-1.png`, and the image is
uploaded as a file under that name, so the agent can open it if it needs
to. Remove an image's pill before sending to leave it out.

### Replying to part of a message

Hover the text of a paragraph, list item, heading, code block, table or
quote in an agent's message and it is tinted, with a reply arrow in the left
margin. Click the passage (or the arrow) and it is added to the end of the
message box as a Markdown `>` quote, with the cursor below it for your
answer. Do it again, in the same message or another one, to answer several
passages in one message. A list item brings its sub-items with it. Empty
space beside or between passages does nothing. Selecting text and following
a link work as usual and quote nothing. To quote less than a whole block,
select the text first and then click the arrow. Messages that are still
streaming, and the **raw** view, have no arrows.

Double-clicking a word still selects it, so a click waits a moment before it
quotes, in case a second click follows. The wait is fitted to you: the
dashboard times your double-clicks anywhere on the page (the last ten, kept
in the browser) and waits a little longer than the slowest, between 80 and
400 ms. Until it has seen three it waits 250 ms. `/doubleclick` shows the
timings and the current wait.

### Keyboard shortcuts

You can read a chat, answer parts of it and move to another chat without
the mouse. Each shortcut is <kbd>Alt</kbd> (<kbd>Option</kbd> on a Mac)
plus a key, so it works while you are typing in the message box.

| Keys | What it does |
|---|---|
| <kbd>Alt</kbd>+<kbd>↑</kbd> / <kbd>↓</kbd>, or <kbd>Alt</kbd>+<kbd>K</kbd> / <kbd>J</kbd> | Highlight the previous / next passage of the agent's messages |
| <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>↑</kbd> / <kbd>↓</kbd> (or <kbd>K</kbd> / <kbd>J</kbd>) | Jump to the top of the previous / next agent message |
| <kbd>Alt</kbd>+<kbd>Enter</kbd>, or <kbd>Alt</kbd>+<kbd>R</kbd> | Quote the highlighted passage in your reply |
| <kbd>Alt</kbd>+<kbd>[</kbd> / <kbd>]</kbd> | Open the previous / next chat in the sidebar |
| <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>[</kbd> / <kbd>]</kbd> | Go to the previous / next project (its first chat) |
| <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>A</kbd> | Archive the open chat and open the next one in the sidebar; on an archived chat, unarchive it |

The passages are the same ones the mouse quotes (see "Replying to part of a
message"). The first <kbd>Alt</kbd>+<kbd>↑</kbd> highlights the last passage
of the latest message. Quoting leaves the highlight where it is, so you can
type an answer, move on and quote the next one. The highlight goes away when
you send, switch chats, or press <kbd>Esc</kbd> while the agent isn't running.
Chats are stepped through in the order the sidebar shows them, skipping
collapsed projects, closed agent trees and hidden archived chats.

When the cursor isn't in a text box, the letter and bracket keys work
without <kbd>Alt</kbd> (<kbd>J</kbd>, <kbd>K</kbd>, <kbd>R</kbd>,
<kbd>[</kbd>, <kbd>]</kbd>, <kbd>Shift</kbd>+<kbd>A</kbd>, and <kbd>Enter</kbd> unless a button has focus),
<kbd>I</kbd> or <kbd>/</kbd> puts the cursor in the message box, and
<kbd>?</kbd> lists the shortcuts. So does `/keys`.

The shortcuts go by the physical key, so on a Mac they replace the symbols
<kbd>Option</kbd> types with those keys (˚, ∆, ®, “, ‘).

### Math in chat

The dashboard renders LaTeX math with KaTeX: `\(...\)` or `$...$` inline,
and `\[...\]` or `$$...$$` for display equations. Equations render as
responses stream in, and in existing conversations when you reopen them.
Messages containing math use browser-flow layout so fractions, aligned
equations, and tables aren't constrained to terminal character cells;
other messages keep the terminal-style renderer.

Code spans and code blocks stay literal. The **raw** toggle shows the
original Markdown/LaTeX, including while streaming. Unsupported or incomplete
TeX falls back to readable source rather than interrupting the message.
KaTeX and its fonts are served locally with the dashboard.

### Long tasks: compaction and handoff

Two ways to deal with a chat that has outgrown its context.

**Compaction** summarizes the conversation in place. Pi does it
automatically when the window is nearly full; `defaults.compaction.auto_compact_at`
moves that trigger down to a fraction of the window, per model:

```toml
[defaults.compaction]
auto_compact_at    = 0.4                       # compact at 40% of the window
auto_compact_models = ["myprovider/claude-*"]  # empty = every model
```

That lives in the *host's* `~/.pirouette/config.toml` (the server reads it),
or as `PIROUETTE_AUTO_COMPACT_AT` / `PIROUETTE_AUTO_COMPACT_MODELS` in the
server's environment. It re-derives on a model switch, so moving an agent
from a 1M-token model to a 200k one doesn't leave it compacting every turn.
`/compact [instructions]` still compacts on demand.

Agents can compact *themselves*: `pru compact` with no argument targets the
caller, and waits for its current turn to end rather than aborting the tool
call that asked for it. Once the summary is written the agent gets a
"continue" message as a new turn, so it picks the task back up on its own:

```bash
pru compact --instructions "keep the repro steps and the PR state; drop the log dumps"
pru compact other-agent --message "carry on with the migration"  # or --now to abort its turn
```

The packaged `compact` skill tells agents when to reach for it.

To use different thresholds for different models, add ordered rules:

```toml
[defaults.compaction]
auto_compact_at = 0  # unmatched models keep pi's default reserve

[[defaults.compaction.rules]]
models = ["claude-*"]
auto_compact_at = 0.4

[[defaults.compaction.rules]]
models = ["gpt-*"]
auto_compact_at = 0.8
```

The first matching rule wins, before the fallback `auto_compact_at` /
`auto_compact_models` settings. Rule globs match either `provider/model-id`
or the bare model ID, case-insensitively; use `["*"]` for a catch-all.
A rule with `auto_compact_at = 0` selects pi's default reserve, not a later
rule. Existing configurations without rules behave exactly as before.
`keep_recent_tokens` remains shared; when unset, each model keeps a quarter
of its own trigger budget.

`PIROUETTE_AUTO_COMPACT_RULES` can replace the rule array with JSON
(e.g. `'[{"models":["gpt-*"],"auto_compact_at":0.8}]'`); `[]` clears it.
The existing `PIROUETTE_AUTO_COMPACT_AT` / `PIROUETTE_AUTO_COMPACT_MODELS`
variables only override the fallback, not explicit rules. Invalid rules are
skipped with warnings. Restart the server after changing the host policy;
it is cached for the process lifetime. Hosted sessions use this policy,
not `compaction` values from standalone pi's `settings.json`.

The dashboard distinguishes successful, failed, and cancelled compactions.
Failures show the error returned by pi (also recorded in the server log),
not a successful “context compacted” message. The outcome stays visible
through subsequent events and history refreshes in the current browser
session; successful compactions show the before/estimated-after token counts
when available. A failed compaction may need `/compact` with instructions for
a shorter summary, or a `/handoff` to a fresh agent.

**Handoff** throws the conversation away and keeps the work. A new agent
starts in the *same worktree* — same branch, same uncommitted changes, same
model — with an empty context and a briefing; the outgoing chat is archived
and then stopped:

```bash
pru handoff <agent> --message-file notes.md   # or --message "..."
```

`/handoff [briefing]` does it from the dashboard and follows the successor.
Agents can hand *themselves* off: `pru handoff` with no argument picks up
the caller's own id, and the packaged `handoff` skill tells them how to
write a briefing worth reading. Nothing is copied from the old
conversation, which is the point — use `/fork` when you want the history.

Deleting either agent with `--worktree` leaves the shared worktree alone as
long as the other still points at it.

**Agents talking to agents.** `pru send` run from inside an agent is sent
*as that agent*. The recipient gets it as a new turn headed with who sent
it and the `pru send <id>` command to reply with, and the dashboard shows
it as a blue "from agent <name>" row (the name opens that chat) rather than
as something you typed. From your own shell `pru send` is still a plain
user message, and `--as-user` forces that from inside an agent. Under the
hood it's a pi custom message, which pi hands the model as a user turn, so
it works with any provider. The packaged `agent-messaging` skill teaches
agents to delegate, brief, check a helper actually started, and reply.

**Getting your attention: `pru notify`.** The dashboard's `notify` toggle
already pings you when an agent finishes a turn, but that ping only ever
says "your turn". `pru notify "<message>"` lets an agent, or a long-running
script it started, raise a notification that says what it needs: "the AWS
login expired, approve code ABCD-EFGH". Add `--url` and clicking the
notification opens that page (a login or PR link) instead of the chat;
`--title` overrides the default title (the agent's name). These fire even
while the dashboard has focus and stay up until dismissed, but only in
dashboards that are open at that moment: nothing is queued for later.

The `notify` toggle cycles through three settings: off (gray), agent
requests only (yellow: just `pru notify`), and all (blue: requests plus
turn-end and error pings). If it was on before this setting existed, it
starts on all.

**Waiting without polling: `pru watch`.** An agent that has pushed a PR
or started a long job can hand the waiting to the server and end its turn:

```bash
pru watch pr 123 --note "if green, mark ready for review"
pru watch cmd 'npm run e2e' --timeout 1h
pru watch until 'curl -sf https://staging.example.com/health'
pru watch timer 2h
```

When the watch fires, the server sends the agent a message (queued behind
its current turn; `--steer` to deliver after the current step) saying what
happened: the failing checks with links, the new review, the exit code and
last lines of output. The dashboard shows it as a yellow "watch w3 fired"
row. Until then, a chat whose turn is over but which is waiting on a watch
has a hollow blue ring in the chat list instead of the filled dot, so you
can tell it from one that is waiting on you. A `pr` watch fires when a check fails or all pass, on a new review or
comment, on merge/close, or on a new merge conflict (`--on` narrows that).
`pr` and `until` poll: their checks start 5s apart and back off to a
tenth of the time waited so far, capped by `--every` (default 60s), so a
short wait is noticed within seconds and a long one costs a check a
minute. A `cmd` fires the moment its command exits, so a command that
blocks until the event (`gh run watch <id>`, `tail --pid=<pid> -f
/dev/null`, a `while pgrep` loop over ssh) beats polling for it.
A `pr` watch also runs `gh event listen` on the PR where the account has
GitHub's event subscriptions (a preview): a submitted review, a state
change, a merge conflict or a finished check suite triggers a check at
once, and polling drops to the `--every` cap as a fallback (comments have
no event). Without them, or with `PIROUETTE_PR_EVENTS=0`, it only polls.
`pr` and `until` give up after 24h by default and say so. To wait for a
process that is already running, don't use `until '! pgrep -f <pattern>'`:
the watch's own `bash -c` command line contains the pattern, so it never
fires. Bracket a character (`pgrep -f "[t]rain.py"`) or check the PID with
`kill -0`. Every watch fires
once. Watches live in `state/watches.json` and survive a server restart.
A `cmd` runs in its own transient scope of the user's systemd instance
(`pirouette-watch-<id>-*.scope`), outside the service's cgroup, so the
restart doesn't kill it and the next server reports its exit. Where there
is no user instance (it needs linger: `sudo loginctl enable-linger
$USER`), or with `PIROUETTE_WATCH_SCOPE=0`, the restart kills it and the
agent is told. They move
to the successor on handoff and are dropped when their agent is removed.
From your own shell, pass `--agent`. The packaged `watch` skill teaches
agents when to use it.

**Captains.** The packaged `captain` skill turns an agent into a long-lived
coordinator for one area of work: it plans, launches and briefs a crew of
agents (each told to report back with `pru send` and to watch its own PR),
tracks them with watches, reviews what they ship, and gives you a short
"needs you / new / in progress" digest instead of every detail. Start one
with something like `pru launch payments-captain` and a first message of
"You're the captain for <area>. Use the captain skill."

**Agent trees.** An agent that another agent started with `pru launch` is
listed under its launcher in the chat list, and so is a fork under the chat
it was forked from, to any depth. A chat with chats under it starts closed:
its row shows how many it hides (`+3`, green while any of them is working,
red if one has failed), and the ▸ beside it opens one level. Opening a chat
some other way (a link, a question it asks you) opens the trees above it.
A launched agent stays under its launcher even when it works in a different
project, with that project's name beside it. Archiving a chat archives the whole
tree under it. A chat brought back while its launcher stays archived is
listed at the top level. A handoff gives the launched agents, and the outgoing agent's place in the tree,
to the successor. Agents launched before this was
recorded stay at the top level.

The launcher isn't always who an agent works for. When one captain starts
a second and hands it part of its crew, move the crew with
`pru reparent <agent...> --under <captain>` (or run `pru reparent <agent...>`
from the new captain to adopt them), and launch further crew for it with
`pru launch --under <captain>`. `--top` moves chats to the top level. This
only changes where chats sit in the tree; who they report to is whatever
their briefs say.

### Blocked turns: rolling back

When a provider refuses a turn (Anthropic's `refusal` stop reason, an
OpenAI `content_filter`, …) the chat shows the error with a **roll back to
before this turn** button. Whatever triggered the refusal is still in the
agent's context, so later messages tend to be refused too; rolling back
takes the whole turn out of context, starting from the message that began
it, and puts that message back in the input box for you to reword.

`/rollback` does the same for your last message at any time, refused or
not; run it again to go back further. Either way the agent must be between
turns.

Only the conversation is rolled back. Files the agent changed and commands
it ran in the dropped turn stay as they are, and the agent no longer
remembers them — say so in your next message if it matters. Nothing is
deleted from the session file: the dropped turn stays there as a branch
the agent is no longer on.

### Runaway commands: the bash deadline

Pi's `bash` tool has an optional `timeout` and waits forever without one.
Models almost never pass it, so a `find /`, an install against a dead
mirror, or a `--watch` on a queue that never starts leaves the agent parked
in a tool call: the turn says "running", no tokens move, and only a human
hitting interrupt ends it.

Pirouette gives every agent `bash` call a deadline — 30s unless the model
asks for more, and never more than 600s:

```toml
[defaults.bash_timeout]
default_seconds = 30   # 0 restores pi's unbounded behaviour
max_seconds     = 600  # 0 = let the model ask for any timeout
```

That lives in the *host's* `~/.pirouette/config.toml`, or as
`PIROUETTE_BASH_TIMEOUT_SECONDS` / `PIROUETTE_BASH_MAX_TIMEOUT_SECONDS` in
the server's environment. The agent is told about the rule in its system
prompt, and a killed command comes back with the partial output plus the
three ways out: narrow the command, hand it to a watch, or re-run with an
explicit `timeout`. The point of the cap is to make a watch the normal
shape for long work:

```bash
pru watch cmd 'make build' --note 'if it passes, run the e2e tests'
```

The watch runs the command in the background and messages the agent with
the exit code and the end of the output when it exits. `!`-prefixed
commands you run yourself from the dashboard are never timed out.

### Commands that sit and wait

An agent waiting on something (a job, CI, a helper it briefed) tends to do
it in a tool call: `sleep 30; tail build.log`, a loop that checks every
30 seconds, `gh pr checks --watch`. Until the call returns, the chat shows
nothing. So pirouette reads each `bash` command before it runs and refuses
it when the part that runs in the foreground would wait 5 seconds or
more: `sleep`s that add up to that, a `sleep` in a loop, or a command that
follows output (`tail -f`, `watch`, `gh pr checks --watch`, `gh run
watch`, `gh event listen`, `kubectl -w`, `read -t`). It looks inside `bash -c '...'`,
`ssh host '...'` and `python -c` too. The agent gets a message instead of
output, pointing it at `pru watch` and at ending its turn.

A short pause (`kill ...; sleep 2; ./start`) is fine, and so is a `sleep`
that isn't the agent waiting: in a backgrounded command (`setsid ... &`),
in a quoted argument another program runs (`pru watch until '...'`,
`docker run img sleep infinity`), or in a heredoc. A command the check
can't parse runs as usual.

```toml
[defaults.bash_wait]
max_foreground_seconds = 5  # 0 turns the check off
```

Or `PIROUETTE_BASH_MAX_WAIT_SECONDS` in the server's environment.

### Messaging an agent that's running a command

Pi delivers a message sent mid-turn only once the agent's current tool
calls finish. If the agent is ten minutes into a test run, your message
waits ten minutes, unless you interrupt, which kills the tests.

So when you send a message (steer, the default) to an agent whose `bash`
command has been running for more than 5 seconds, pirouette moves the
command to the background instead. The tool call returns at once with the
output so far and a note saying the command is still running and where
the rest of its output goes. The agent reads your message, and the
command carries on. It becomes a `cmd` watch, so when it exits the agent
gets a message with the exit code and the last lines of output, just as
if it had used `pru watch cmd`. Messages from other agents (`pru send`)
do the same; follow-up messages and fired watches don't.

You can also do it without sending anything: the **background** pill in
the chat header (shown while a bash command runs), `/bg`, or
`pru bg <agent>`.

```toml
[defaults.bash_background]
auto_on_message = true  # false: messages wait for the command, as in pi
grace_seconds   = 5     # leave commands younger than this alone
```

Or `PIROUETTE_BASH_AUTO_BACKGROUND` / `PIROUETTE_BASH_BACKGROUND_GRACE_SECONDS`
in the server's environment. To make this work, pirouette runs pi's own
`bash` tool with the command's output going to a log file under
`state/bash-jobs/` rather than a pipe, so the command can outlive the
tool call. Nothing else about the tool changes. If an extension provides
its own `bash` tool, pirouette leaves it in place and this feature is off
for that agent.

### Host

All host commands accept the global `--host <name>` selector.

| command | purpose |
|---|---|
| `pru setup` | Set up / refresh the host (bootstrap + start the server) |
| `pru teardown` | Kill the pirouette tmux session (host stays up; state preserved) |
| `pru destroy [--delete-data]` | Clear local state; `--delete-data` also nukes the host's persistent dirs |
| `pru open` | Open the dashboard (uses `public_url` / `PIROUETTE_URL`) |
| `pru ssh` | Shell into the host's SSH alias |
| `pru tunnel <port>` | Forward an extra port (mainly OAuth loopback flows — see below) |
| `pru logs [-f]` | Tail server logs (`--tmux`, `--entrypoint` for other sources) |
| `pru sync` | Rebuild locally → install on host → restart server |
| `pru sync --npm` | Upgrade the host from the npm registry |
| `pru sync --secrets` | Re-push laptop auth state (`auth.json` etc.) without redeploying |
| `pru self-update` | Update pirouette **from inside the host** (safe for agents — see below) |

### Self-update (agents updating their own host)

`pru sync --npm` runs from your laptop over SSH. But an **agent** running
*inside* pirouette can't safely update its own instance that way: an agent's
shell commands are child processes of the `pirouette.service` systemd cgroup,
so the naive

```sh
npm install -g @neevparikh/pirouette@latest && sudo systemctl restart pirouette
```

self-destructs — restarting the service kills the whole cgroup, including the
very command doing the restart. Any follow-on step never runs.

`pru self-update` fixes this. It launches the install-and-restart work into a
**detached systemd transient unit** (`sudo systemd-run`), i.e. its own cgroup
outside `pirouette.service`, then returns immediately:

```sh
# npm mode (default): installs the published tarball — no build on the host
pru self-update                 # reinstall the configured package @latest + restart
pru self-update --target 1.2.3  # pin a specific version
pru self-update --package @scope/fork@next

# git mode: build + install an unreleased commit straight from GitHub
pru self-update --from-git              # build the repo's default branch
pru self-update --from-git my-branch    # build a branch / tag
pru self-update --ref <sha>             # build a specific commit
pru self-update --package github:owner/repo#branch
```

**It won't move you backwards.** In npm mode the target version is resolved
before anything is installed, and an update that would *downgrade* the host is
refused — `--force` is the only way through, pinning an exact version is not
enough. This is not hypothetical: `--package @neevparikh/pirouette@0.14.2` on a
box running 0.16.1 rolled a live fleet back across a state-schema boundary and
silently destroyed 64 `archived` flags, because an older build drops record
fields it doesn't know about. If the published release is behind the code on
your host (normal when it was installed from git), use `--from-git`. A target
that resolves to the version you're already on is a no-op — it prints and
exits rather than restarting every agent for nothing.

**Dashboard-only updates don't restart.** The server reads the dashboard
(`dist/web/`) from disk on every request. Both `pru self-update` and `pru sync`
fingerprint the install before and after (server code, `package.json` apart
from its version, and every dependency's version). If nothing but the dashboard
changed they leave the server running, so agents and their commands carry on.
Open dashboards show a reload banner and reload by themselves while in the
background with nothing typed. Pass `--restart` to restart anyway.

Every update also snapshots the agent state file to
`state/pirouette-state.json.pre-update-<version>-<ts>` before installing,
keeping the last 10 (`PIROUETTE_UPDATE_STATE_BACKUPS`, `0` disables).

Because the worker lives in a separate cgroup, the service restart doesn't kill
it. The old server exits gracefully (persisting every running agent as
`shutdown` state), and the new server's `resumeAll()` brings those agents back
with their conversations intact — including the agent that kicked off the
update. Follow progress with `journalctl -u pirouette-self-update -f` or
`pru logs` after the restart.

**npm vs git mode.** npm mode installs the published tarball, which already
ships a prebuilt `dist/` — nothing is compiled on the host. Git mode is for
installing code that isn't published yet: it clones the repo, runs `npm ci &&
npm run build && npm pack`, and installs the resulting tarball. (It can't just
`npm install -g <git-ref>`, because npm doesn't install a package's
`devDependencies` when running its `prepare` script for a git dependency, so
the build toolchain would be missing. Building in a fresh clone — where the
repo is the root project — gets the dev deps via `npm ci`.)

> The systemd unit uses `KillMode=mixed`, so on stop/restart only the main
> server process gets `SIGTERM` first — giving it a window to persist agent
> state before systemd `SIGKILL`s any leftover children. This is what makes
> resume-after-restart reliable.

**Resuming the *work*, not just the session.** A restart aborts whatever turn
an agent was in the middle of (its running command is killed). Restoring the
session brings back full history but pi does not re-run the aborted turn, so
without help the agent would silently stall at `waiting_input`. On boot,
`resumeAll()` detects agents that were mid-turn (recorded at graceful shutdown,
or inferred from a crash's leftover `running` state) and injects a short
"continue where you left off" turn so they actually resume working. Agents that
had *finished* and were waiting for you are left alone. Disable with
`PIROUETTE_RESUME_AUTOCONTINUE=0`, or customise the nudge with
`PIROUETTE_RESUME_CONTINUE_MESSAGE`.

The details that make this hold up in practice:

- **The agent that ran `pru self-update` is woken too.** It is the one agent
  the mid-turn rule misses: it prints "update kicked off", *ends its turn*, and
  only then does the installer restart the service 30+ seconds later — so it
  looks finished rather than interrupted. `pru self-update` therefore leaves a
  one-shot "restart notice" in the data dir naming its own session; the next
  server consumes it and nudges that agent with
  `PIROUETTE_SELF_UPDATE_RESUME_MESSAGE` (default: "the update landed, carry
  on"). A notice from an update that never restarted the service expires after
  30 minutes.
- **Nudges are retried.** Right after a restart the provider stack may still be
  waking up (token refresh, model registry), and a rejected first `prompt()`
  used to park the agent in `error` forever. Delivery is retried (immediately,
  +10s, +45s) and the `interruptedTurn` flag is cleared only once a turn is
  actually accepted — so if delivery never succeeds, the *next* boot tries
  again instead of dropping the work.
- **Failed resumes are retried** in the background (+15s, +60s, +180s) rather
  than leaving the agent stuck in `error`.
- **A broken build is rolled back.** The worker snapshots the currently
  installed package (`npm pack`) before installing, polls `/api/health` after
  the restart, and if the new build never answers within
  `PIROUETTE_UPDATE_HEALTH_TIMEOUT` seconds (default 90) it reinstalls the
  snapshot and restarts again. (`/api/health` only answers *after*
  `resumeAll()` finishes, so the timeout has to cover the resume too — measured
  at ~2 s for 24 agents on a real host, so the default has plenty of room.) A self-update that can't come up is the one
  failure mode where *no* agent resumes, so it is undone automatically. Set the
  timeout to `0` to disable both the check and the rollback.

### Config

| command | purpose |
|---|---|
| `pru config show` | Show effective merged config |
| `pru config path` | Print config file search paths |
| `pru config edit` | Open `~/.pirouette/config.toml` in `$EDITOR` |

### Environment variables

| var | default | purpose |
|---|---|---|
| `PIROUETTE_SELECTED_HOST` | — | Host to target (set by `--host`) |
| `PIROUETTE_URL` | selected host's `public_url` | CLI → server URL (overrides config). The server exports its own loopback URL, so `pru` works inside an agent |
| `PIROUETTE_HOST` | `127.0.0.1` | Server bind host (set on the host by setup) |
| `PIROUETTE_PORT` | `7777` | Server port |
| `PIROUETTE_DATA_DIR` | `.pirouette/data` | Server data directory |
| `PIROUETTE_AUTO_COMPACT_AT` | `0` | Compact at this fraction of the context window (overrides config) |
| `PIROUETTE_AUTO_COMPACT_MODELS` | — | Comma-separated model globs the fallback threshold applies to |
| `PIROUETTE_AUTO_COMPACT_RULES` | — | JSON array replacing per-model compaction rules (`[]` clears them) |
| `PIROUETTE_AUTO_COMPACT_KEEP_RECENT_TOKENS` | — | Tokens kept verbatim after a compaction |
| `PIROUETTE_BASH_TIMEOUT_SECONDS` | `30` | Deadline on an agent `bash` call with no explicit `timeout` (`0` = unbounded) |
| `PIROUETTE_BASH_MAX_TIMEOUT_SECONDS` | `600` | Cap on an explicit `timeout` (`0` = uncapped) |
| `PIROUETTE_BASH_AUTO_BACKGROUND` | `1` | `0`: a message no longer moves the agent's running `bash` commands to the background |
| `PIROUETTE_BASH_BACKGROUND_GRACE_SECONDS` | `5` | Only commands that have run this long are moved |
| `PIROUETTE_RESUME_AUTOCONTINUE` | `1` | `0` leaves restart-interrupted agents parked at `waiting_input` |
| `PIROUETTE_RESUME_CONTINUE_MESSAGE` | see above | Nudge sent to an agent whose turn a restart cut short |
| `PIROUETTE_SELF_UPDATE_RESUME_MESSAGE` | see above | Nudge sent to the agent that ran `pru self-update` |
| `PIROUETTE_UPDATE_HEALTH_TIMEOUT` | `90` | Seconds to wait for `/api/health` after a self-update before rolling back (`0` disables) |
| `PIROUETTE_UPDATE_STATE_BACKUPS` | `10` | Pre-update state-file snapshots to keep (`0` disables) |

## Authenticating tools inside the host

Most modern CLIs support **device flow** — they print a URL and a short code,
you approve on any device. No local callback, no port forwarding:

| tool | what to run |
|---|---|
| AWS SSO | `aws sso login` |
| GitHub CLI | `gh auth login --web` |
| gcloud | `gcloud auth login --no-launch-browser` |
| Tailscale | `tailscale up` |

For these, `pru ssh`, run the command, copy the URL into your laptop browser,
approve, done.

The exception is OAuth tools that **only** support the "loopback IP" flow
(e.g. `gws`). For these, forward the callback port:

```bash
# Terminal 1 — on the host
pru ssh
gws auth login --services drive,sheets
# Note the port from the URL, e.g. redirect_uri=http://localhost:42103

# Terminal 2 — on laptop
pru tunnel 42103
# (foreground; ctrl-c to close when auth is done)

# Then paste the URL gws printed into your browser.
```

Use `LOCAL:REMOTE` (e.g. `pru tunnel 8080:42103`) for asymmetric ports, or
`--background` to add the forward and return (close with `pru tunnel --close
42103`).

### Running a login from the dashboard

When the login that lapsed is the one your agents' model provider needs,
no agent can renew it for you, and you may not have a terminal to hand.
List the command in the **host's** `~/.pirouette/config.toml` and the
dashboard gets a **host** button (top of the sidebar) that runs it:

```toml
[[defaults.host_commands]]
name = "provider login"
command = "my-cli login"                  # run with /bin/sh -c, as the server's user
description = "Renew the login agents use for model calls"   # optional
timeout_seconds = 300                     # optional, default 600
```

Restart the server after editing the list. The button opens a list of the
configured commands; **run** starts one on the host and shows its output as
it arrives, with URLs as links, so a device-flow login is two clicks. Close
the dialog and the command keeps running; reopen it to see how it went.
**stop** ends it.

Details:

- A command runs in the server's environment and home directory, with stdin
  closed, and one run of each at a time. Output is kept in memory (the last
  64 KB), not on disk.
- `BROWSER` is set to `echo` unless the server's environment already sets
  it, so a tool that tries to open a browser prints the URL instead.
  `PIROUETTE_HOST_COMMAND` holds the command's id, for scripts that behave
  differently when started from the dashboard.
- A loopback-only OAuth flow still needs its callback port forwarded
  (`pru tunnel`, above) before you click the link.
- The dashboard can only start commands from this list; the API takes a
  command's id, not a command line. That isn't a security boundary against
  someone who can reach the dashboard, who already has a shell through any
  agent (see below).

## Trust model

Pirouette has no application-layer authentication. The HTTP and WebSocket
APIs are open to anyone who can reach the listener. What keeps that narrow:

- **Loopback bind (default).** The server binds `127.0.0.1` on the host; the
  only way in is an SSH tunnel from your laptop. The host's network can't
  reach the listener at all — safe even on a shared k8s pod network.
- **`bind_host = "0.0.0.0"` (opt-in).** Needed when something in front of the
  loopback bind must reach it (a docker `-p` mapping, a host-level `tailscale
  serve`). The perimeter is then whatever fronts it (the SSH tunnel into the
  container, or your tailnet ACL).
- **Tailscale.** When `tailscale.enabled`, the server stays bound to loopback;
  `tailscale serve` (same netns) bridges the tailnet's :443 to it. The
  perimeter is your tailnet ACL.
- **Same-origin web app.** The dashboard is served from the same listener as
  the API. Cross-origin requests are rejected by `Host` (HTTP) and `Origin`
  (WebSocket) validation; no `Access-Control-Allow-*` headers. (DNS-rebinding
  defense; not auth.) Non-loopback hostnames must be allow-listed via
  `hosts.<name>.allowed_hosts`.

In practice: **anyone who can open a TCP connection to the dashboard port has
shell access on the host.** The agents have full bash/edit/write tools by
design.

The browser treats message content as untrusted: raw HTML is displayed as
text, Markdown links allow only HTTP(S), mailto and relative destinations,
and remote images become click-to-open links rather than automatic loads.
KaTeX runs with untrusted commands disabled; its generated markup is sanitized
with DOMPurify. A response CSP forbids inline scripts, event handlers, eval,
frames and arbitrary external resources. Local image documents, including
SVG opened in a tab, receive a separate sandbox CSP with scripts disabled and
an opaque origin. The existing Google Fonts stylesheet/font hosts are the
only external resource exceptions; JavaScript is self-hosted.

**This is not a sandbox for agents with host access.** An agent that can
rewrite the served JavaScript or server can bypass these protections. Running
intentionally hostile agents safely requires a separately protected dashboard
service and execution environment: no agent write access to serving code,
configuration or credentials, and no privilege escalation into that service.
A separate account alone is insufficient if agents can use sudo to cross the
boundary. Worktree file serving also is not filesystem isolation (symlinks
can reference files outside the worktree).

### Things you're trusting (the supply chain)

- The npm package `@neevparikh/pirouette` (or whatever `defaults.npm_package`
  points at).
- The dotfiles repo at `dotfiles.clone_url`.
- The keys served at `dotfiles.authorized_keys_url`.
- Trust-on-first-use SSH host keys (governed by your `~/.ssh/config`).

Browser libraries (marked, marked-highlight, DOMPurify, highlight.js,
KaTeX, Tailwind) are vendored at build time — no CDN dependency at runtime.

## Architecture

```
Your laptop                         Host (devpod / VM / container)
───────────         SSH tunnel      ──────────────────────────────
pru CLI  ───────  localhost:7777 ─────── :7777  pirouette server
                  (or tailscale serve)            ├── agent manager (pi SDK)
Browser  ───────  localhost:7777 ─────── :7777   ├── HTTP + WebSocket
                                                  └── web dashboard (static)
pru ssh ─────────────── ssh <alias> ───────────  tmux: pirouette server
                                                                     │
                                  persistent volume ($PIROUETTE_DATA_DIR,
                                  $HOME) ─────────────────────────────┘
```

## License

MIT.

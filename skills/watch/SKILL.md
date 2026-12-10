---
name: watch
description: Have the pirouette server wake you with a message when something you're waiting on happens, instead of sleeping or polling in a tool call. Use after pushing a PR (CI results, reviews, merge), when starting a long build, test run, or job, when waiting for a condition (a file, a deploy, a run finishing), or when you need to check back later.
---

# Waiting with `pru watch`

A tool call that sleeps or polls ties you up, shows nothing while it
waits, and dies if the server restarts; pirouette refuses a `bash` command
that would wait for more than a few seconds. A **watch** hands the waiting
to the server:
you set it, end your turn, and the server sends you a message when it
fires. The message starts a new turn, or is queued behind your current
one.

```bash
pru watch pr 123                         # PR checks, reviews, merge, conflicts
pru watch cmd 'npm run e2e'              # run in the background, wake on exit
pru watch until 'curl -sf https://staging.example.com/health' --every 30s
pru watch timer 2h --note "check whether the backfill caught up"
pru watch ls                             # your pending watches
pru watch rm w12                         # cancel one
```

Every kind takes `--note "<text>"`. The note comes back in the wake-up
message, so write down what you meant to do next ("if green, mark #123
ready for review"). By the time the watch fires your context may have been
compacted.

## The kinds

- **`pr <number|url>`** (`-R owner/repo` outside the repo). Fires on the
  first of these: a check fails (the others may still be running); all
  checks pass; a new review or comment arrives; the PR is merged or
  closed; it gets a merge conflict. If the checks have already finished
  when you set it, it fires right away. `--on checks,reviews,merged,conflict`
  narrows it. Inline review comments aren't in the message, only the
  review that contains them, so read them with `gh` when one arrives.
  Where the GitHub account has event subscriptions (`gh event listen`),
  the server also listens for the PR's events, so a review, merge,
  conflict or finished CI workflow wakes you within seconds; new
  comments are still found by polling.
- **`cmd '<command>'`** runs the command in the background, in the
  current directory, and fires when it exits. The message has the exit
  code, the last 40 lines of output, and the path to the full log.
  `--timeout 1h` kills it if it runs too long. It runs in its own systemd
  scope, so it carries on through a pirouette restart and still wakes you
  when it exits. (On a host without a systemd user instance a restart
  kills it, and you're told so.)
- **`until '<command>'`** re-runs the command and fires the first time
  it exits 0, with its output. Runs start 5s apart and back off to a
  tenth of the time waited so far, capped by `--every` (default 60s), so
  it fires within seconds of a short job finishing. Leave `--every` off
  unless each run is expensive. Make the command cheap and side-effect
  free; it may run hundreds of times.
  To wait for a process to end, see below: the obvious `pgrep` check
  never fires.
- **`timer <duration>`**: `30m`, `2h`, `1d`.

`pr` and `until` give up after 24h by default (`--timeout` to change it,
30 days max) and wake you to say so. Every watch fires once. Set a new one
if you need to keep waiting, e.g. after pushing a fix for a failed check.

Quote the command as one argument. Unquoted words that start with `-`
are read as `pru` options.

## Prefer a watch that fires on the event

`until` and `pr` only notice a change when they next check. A `cmd`
watch fires the moment its command exits, so when the wait can be
written as a command that blocks until the thing happens, use `cmd`:

```bash
# A job you're starting: run it under the watch.
pru watch cmd './train.sh > /tmp/train.log 2>&1'

# A line appearing in a log (fires as it's written; --pid=$$ stops the tail):
pru watch cmd 'grep -m1 -E "DONE|Traceback" <(tail -n +1 -F --pid=$$ /tmp/run.log); tail -20 /tmp/run.log'

# A process that's already running, by PID:
pru watch cmd 'tail --pid=12345 -f /dev/null; tail -20 /tmp/run.log'

# A job on another machine: loop there, in one ssh call.
pru watch cmd "ssh -o ServerAliveInterval=30 box 'while pgrep -f \"[r]un.py\" >/dev/null; do sleep 5; done; tail -20 run.log'"

# One GitHub Actions run:
pru watch cmd 'gh run watch 123456 --exit-status -i 5 >/dev/null; gh run view 123456 --json conclusion -q .conclusion'
```

These would be refused as a plain `bash` call; inside `pru watch cmd`
they run in the background, which is the point. If an ssh connection
drops, the watch fires with a non-zero exit code; check and set it again.

Use `until` for checks that can't block (an HTTP endpoint, an API with
no streaming or wait command), and `pr` for PRs: it covers checks that
haven't registered yet, reviews and merges, which `gh pr checks --watch`
doesn't. To wait only for a merge, `pru watch pr <n> --on merged`.

## Waiting for a process to finish

If you're starting the job, start it with `pru watch cmd '<job>'` (over
ssh too: `pru watch cmd 'ssh box ./run.sh'`) and you'll hear when it
exits, with its exit code and output. Prefer that to `setsid ... &`
plus a watch that polls for the process.

If the job is already running, don't write `until '! pgrep -f
train.py'`: it never fires. `pgrep -f` matches full command lines,
and the watch runs its check in `bash -c '! pgrep -f train.py'`,
whose own command line contains the pattern, so pgrep always finds
something. The same goes for `[ -z "$(pgrep -f ...)" ]`, `ps aux | grep
...`, and the same checks run through `ssh`. Instead:

- Bracket one character so the pattern no longer matches its own text:
  `until '! pgrep -f "[t]rain.py"'`.
- Or wait on the PID: `cmd 'tail --pid=12345 -f /dev/null'` (locally,
  fires at once) or on a file the job writes when it's done.

Run the check once yourself before setting the watch: it should exit
non-zero while the job runs, and nothing in it should still match once
the job is gone.

## Who gets woken

From inside an agent, the watch wakes you. `--agent <id>` wakes someone
else, e.g. a crew agent setting a watch that should wake its captain.
`--steer` delivers the message after the agent's current step instead of
after its whole turn.

## Habits

- After `gh pr create` or a push that should go green, run `pru watch pr
  <n>` and end your turn with a short status, rather than
  `gh pr checks --watch`.
- Setting a watch and then sleeping until it fires defeats it: the watch's
  message only arrives once your turn ends. Set it, then end your turn or
  get on with other work.
- When it fires on a failure, read the failing log
  (`gh run view <run-id> --log-failed`), fix, push, and set a new watch.
- Don't stack duplicate watches on the same thing. Check `pru watch ls`
  first.
- Watches survive a handoff: they move to your successor.

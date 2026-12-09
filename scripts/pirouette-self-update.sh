#!/usr/bin/env bash
# Pirouette self-update worker.
#
# Reinstalls pirouette and restarts the systemd service, unless the update
# changed only the dashboard (see "UI-only updates" below). This is the step
# that MUST NOT die when the service restarts, so it is designed to run
# inside its OWN systemd transient unit (its own cgroup), detached from
# `pirouette.service`. `pru self-update` launches it via `sudo systemd-run`
# for exactly this reason:
#
#   - An agent runs `pru self-update` from its pi bash tool.
#   - That bash process is a child of pirouette.service's cgroup, so when
#     the service restarts it (and every other in-flight agent command)
#     gets killed. If the install-and-restart logic ran *there*, the
#     restart would kill the very command doing the restart -- the exact
#     failure mode this whole feature exists to fix.
#   - Instead `pru self-update` only *launches* this script into a
#     separate transient unit and returns immediately. This script then
#     survives the restart because it lives outside pirouette's cgroup.
#
# Two install sources (chosen by which env vars are set):
#
#   npm mode  (PIROUETTE_PACKAGE)          -> `npm install -g <spec>` from
#       the registry. The published tarball already contains a built
#       `dist/`, so nothing is compiled here.
#
#   git mode  (PIROUETTE_UPDATE_GIT_URL)   -> clone the repo, `npm ci`,
#       `npm run build`, `npm pack`, then `npm install -g <tarball>`. Used
#       to install an unreleased commit. We build in a fresh clone (rather
#       than letting `npm install -g <git-ref>` do it) because npm does
#       NOT install a package's devDependencies when running its `prepare`
#       script for a git dependency -- so the build tooling is missing and
#       the build fails. A fresh clone treated as the root project DOES
#       get devDependencies via `npm ci`, so building there works.
#
# Inputs (environment):
#   PIROUETTE_PACKAGE         npm spec for npm mode, e.g.
#                             "@neevparikh/pirouette@latest".
#   PIROUETTE_UPDATE_GIT_URL  git clone URL for git mode. Takes precedence
#                             over PIROUETTE_PACKAGE when set.
#   PIROUETTE_UPDATE_GIT_REF  branch/tag/sha to build (git mode; optional,
#                             defaults to the repo's default branch).
#   PIROUETTE_DATA_DIR        where to append the self-update log and where
#                             the state file lives (optional; the log falls
#                             back to $HOME/logs).
#   PIROUETTE_UPDATE_STATE_BACKUPS
#                             how many pre-update state snapshots to keep
#                             (default: 10; 0 disables snapshotting).
#   PIROUETTE_SERVICE_NAME    systemd unit to restart (default: pirouette).
#   PIROUETTE_UPDATE_SETTLE   seconds to wait before starting, so the
#                             launching agent command can return cleanly
#                             first (default: 2).
#   PIROUETTE_PORT            port to health-check after the restart
#                             (default: 7777).
#   PIROUETTE_UPDATE_HEALTH_TIMEOUT
#                             seconds to wait for the new server to answer
#                             /api/health before rolling back (default: 90;
#                             0 disables the health check + rollback).
#   PIROUETTE_UPDATE_RESTART  "auto" (default) skips the restart for UI-only
#                             updates; "always" restarts regardless.
#
# UI-only updates: the server reads the dashboard (dist/web/) from disk on
# every request, so an update that changes nothing else doesn't need a
# restart, and skipping it spares every agent's running commands. We
# fingerprint the install before and after (scripts/pirouette-fingerprint.mjs,
# copied out first so both runs use the same code) and restart only if the
# fingerprints differ or either couldn't be taken. Open dashboards notice
# the new files and offer a reload.
#
# Rollback: before installing, we `npm pack` the currently-installed global
# package into a tarball. If the new build never answers /api/health we
# reinstall that tarball and restart again. The whole point of the feature
# is that agents come back after an update; a broken build that leaves the
# service crash-looping is the worst possible outcome, so we undo it.

set -uo pipefail

SERVICE_NAME="${PIROUETTE_SERVICE_NAME:-pirouette}"
PACKAGE="${PIROUETTE_PACKAGE:-}"
GIT_URL="${PIROUETTE_UPDATE_GIT_URL:-}"
GIT_REF="${PIROUETTE_UPDATE_GIT_REF:-}"
SETTLE="${PIROUETTE_UPDATE_SETTLE:-2}"
HEALTH_PORT="${PIROUETTE_PORT:-7777}"
HEALTH_TIMEOUT="${PIROUETTE_UPDATE_HEALTH_TIMEOUT:-90}"
RESTART_MODE="${PIROUETTE_UPDATE_RESTART:-auto}"
BACKUP_TARBALL=""
FINGERPRINT_DIR=""
OLD_FINGERPRINT=""

# Resolve a log destination that survives restarts and that `pru logs`
# can surface. Prefer the data dir; fall back to $HOME/logs.
if [ -n "${PIROUETTE_DATA_DIR:-}" ] && mkdir -p "$PIROUETTE_DATA_DIR/logs" 2>/dev/null; then
    LOG_FILE="$PIROUETTE_DATA_DIR/logs/self-update.log"
else
    mkdir -p "$HOME/logs" 2>/dev/null || true
    LOG_FILE="$HOME/logs/self-update.log"
fi

log() {
    local line
    line="[self-update $(date -u +%Y-%m-%dT%H:%M:%SZ)] $*"
    # Journal (via stdout, when run as a systemd unit) + persistent file.
    printf '%s\n' "$line"
    printf '%s\n' "$line" >> "$LOG_FILE" 2>/dev/null || true
}

# Drop the rollback snapshot (a ~500KB tarball in TMPDIR). Called on every
# exit path so a run that never needs it doesn't litter /tmp.
cleanup_backup() {
    [ -n "$BACKUP_TARBALL" ] || return 0
    rm -rf "$(dirname "$BACKUP_TARBALL")" 2>/dev/null || true
    BACKUP_TARBALL=""
}

cleanup_fingerprint() {
    [ -n "$FINGERPRINT_DIR" ] || return 0
    rm -rf "$FINGERPRINT_DIR" 2>/dev/null || true
    FINGERPRINT_DIR=""
}

fail() {
    log "ERROR: $*"
    cleanup_backup
    cleanup_fingerprint
    exit 1
}

# --- rollback safety net ---------------------------------------------------

# Snapshot the agent state file before we touch anything.
#
# This is the cheapest possible insurance against the worst thing an update
# can do. On 2026-07-27 a rollback to 0.14.2 -- a build that predates the
# `archived` and `interruptedTurn` fields -- loaded and re-saved the state
# file, and because `migrateAgent()` rebuilds each record field by field,
# every field the old build didn't know about was silently dropped: 64
# archived flags gone, across 70 agents. Nothing detected it, because the
# rewritten file was perfectly valid JSON; the existing `.broken-<ts>`
# quarantine only fires on a PARSE failure. The set had to be reconstructed
# by hand from API output that happened to still be in a chat log.
#
# A copy costs milliseconds and a few KB. Take it every time.
#
# Caveat worth knowing: this captures the state as of just before the
# install, so it misses whatever the old server writes during its graceful
# shutdown (notably the mid-turn `interruptedTurn` flags). It is a
# disaster-recovery net for schema-destroying rewrites, not a point-in-time
# backup.
snapshot_state_file() {
    local keep="${PIROUETTE_UPDATE_STATE_BACKUPS:-10}"
    [ "$keep" -gt 0 ] 2>/dev/null || { log "state snapshots disabled"; return 0; }
    [ -n "${PIROUETTE_DATA_DIR:-}" ] || { log "WARN: PIROUETTE_DATA_DIR unset; no state snapshot"; return 0; }

    local state="$PIROUETTE_DATA_DIR/state/pirouette-state.json"
    if [ ! -f "$state" ]; then
        log "WARN: no state file at $state; nothing to snapshot"
        return 0
    fi

    local from dest
    from="$(pirouette --version 2>/dev/null || echo unknown)"
    dest="$state.pre-update-${from}-$(date -u +%Y%m%dT%H%M%SZ)"
    if cp -p "$state" "$dest" 2>/dev/null; then
        log "state snapshot: $dest ($(wc -c < "$dest" 2>/dev/null || echo '?') bytes)"
    else
        # Not fatal, but say it loudly: we are about to swap the binary that
        # owns this file with no way back to its current contents.
        log "WARN: could not snapshot $state -- proceeding WITHOUT a state backup"
        return 0
    fi

    # Keep the newest $keep snapshots; drop the rest.
    local old
    old="$(ls -1t "$state".pre-update-* 2>/dev/null | tail -n +$((keep + 1)))"
    if [ -n "$old" ]; then
        printf '%s\n' "$old" | while read -r f; do rm -f "$f"; done
        log "pruned $(printf '%s\n' "$old" | wc -l) old state snapshot(s), keeping $keep"
    fi
}

# Pack the *currently installed* global package so we can put it back if
# the new build doesn't come up. The installed tree already contains a
# prebuilt dist/, and package.json "files" lists everything we ship, so a
# plain `npm pack` of that directory round-trips fine (no build needed).
# Where is the package currently installed? Try, in order: the `pirouette`
# / `pru` bins on PATH (follow the symlink into
# <prefix>/lib/node_modules/<pkg>/dist/... and walk up to package.json),
# then the conventional global roots. PATH can be minimal inside a
# transient unit, hence the fallbacks.
installed_package_dir() {
    local bin dir candidate
    for bin in pirouette pru; do
        candidate="$(command -v "$bin" 2>/dev/null)" || continue
        [ -n "$candidate" ] || continue
        candidate="$(readlink -f "$candidate" 2>/dev/null || echo "$candidate")"
        dir="$(dirname "$candidate")"
        while [ "$dir" != "/" ] && [ ! -f "$dir/package.json" ]; do
            dir="$(dirname "$dir")"
        done
        if [ -f "$dir/package.json" ]; then
            printf '%s\n' "$dir"
            return 0
        fi
    done
    for dir in "$(npm root -g 2>/dev/null)/@neevparikh/pirouette" \
               "$HOME/.npm-global/lib/node_modules/@neevparikh/pirouette" \
               "/usr/local/lib/node_modules/@neevparikh/pirouette"; do
        if [ -f "$dir/package.json" ]; then
            printf '%s\n' "$dir"
            return 0
        fi
    done
    return 1
}

snapshot_current_install() {
    local dir
    dir="$(installed_package_dir)" || dir=""
    if [ -z "$dir" ]; then
        log "WARN: no existing global install found; rollback disabled"
        return 0
    fi
    local outdir tarball stage
    outdir="$(mktemp -d "${TMPDIR:-/tmp}/pirouette-rollback.XXXXXX")" || return 0

    # We want a bit-for-bit snapshot of what is installed (dist/ is already
    # built there), not a rebuild -- the global install has no
    # devDependencies, so running `prepare` would fail.
    #
    # `npm pack --ignore-scripts` is NOT enough: as of npm 10.9 packing a
    # *directory* runs that directory's `prepare` script regardless of the
    # flag (and of npm_config_ignore_scripts). Here `prepare` is `npm run
    # build`, which needs esbuild/tsc -- absent from a global install -- so
    # the pack failed, the snapshot came out empty, and every self-update
    # silently ran with "rollback disabled". The safety net was only ever
    # missing at the exact moment it was needed, which is why it went
    # unnoticed.
    #
    # So: stage a copy (node_modules excluded -- `files` omits it anyway,
    # and it's ~170MB against ~2MB of package), drop the build lifecycle
    # hooks from the copy's package.json, and pack that instead. The
    # staged tree is otherwise identical to what's installed.
    stage="$outdir/stage"
    if mkdir -p "$stage" && tar -C "$dir" --exclude=./node_modules -cf - . 2>/dev/null | tar -C "$stage" -xf - 2>/dev/null; then
        node -e '
            const fs = require("node:fs");
            const p = process.argv[1] + "/package.json";
            const pkg = JSON.parse(fs.readFileSync(p, "utf8"));
            for (const s of ["prepare", "prepack", "postpack"]) delete pkg.scripts?.[s];
            fs.writeFileSync(p, JSON.stringify(pkg, null, 2) + "\n");
        ' "$stage" 2>/dev/null || log "WARN: could not strip lifecycle scripts from the snapshot copy"
        tarball="$( cd "$stage" && npm pack --silent --ignore-scripts --pack-destination "$outdir" 2>/dev/null | tail -1 )"
        rm -rf "$stage"
    else
        log "WARN: could not stage a copy of the current install"
        tarball=""
    fi
    if [ -n "$tarball" ] && [ -f "$outdir/$tarball" ]; then
        BACKUP_TARBALL="$outdir/$tarball"
        log "rollback snapshot: $BACKUP_TARBALL"
    else
        rm -rf "$outdir"
        log "WARN: could not snapshot the current install; rollback disabled"
    fi
}

# Poll the server's health endpoint. Returns 0 as soon as it answers.
wait_for_health() {
    local deadline=$(( SECONDS + HEALTH_TIMEOUT ))
    while [ "$SECONDS" -lt "$deadline" ]; do
        if curl -fsS --max-time 3 "http://127.0.0.1:${HEALTH_PORT}/api/health" >/dev/null 2>&1; then
            return 0
        fi
        sleep 2
    done
    return 1
}

rollback() {
    [ -n "$BACKUP_TARBALL" ] || { log "ERROR: no rollback snapshot available; leaving the box on the new build"; return 1; }
    log "ROLLING BACK to the previous build ($BACKUP_TARBALL)"
    npm install -g "$BACKUP_TARBALL" 2>&1 | tail -20
    [ "${PIPESTATUS[0]}" -eq 0 ] || { log "ERROR: rollback install failed"; return 1; }
    sudo systemctl restart "$SERVICE_NAME" || { log "ERROR: rollback restart failed"; return 1; }
    if wait_for_health; then
        log "rollback complete; service healthy on the previous version ($(pirouette --version 2>/dev/null || echo unknown))"
    else
        log "ERROR: still unhealthy after rollback; check 'journalctl -u $SERVICE_NAME'"
        return 1
    fi
}

# --- UI-only detection -----------------------------------------------------

# Copy the fingerprint script out of the package (the install is about to
# replace it) and fingerprint the current install. Leaves OLD_FINGERPRINT
# empty when that isn't possible, which means "restart".
fingerprint_current_install() {
    [ "$RESTART_MODE" = "always" ] && { log "restart forced (PIROUETTE_UPDATE_RESTART=always)"; return 0; }
    local src dir
    src="$(dirname "${BASH_SOURCE[0]}")/pirouette-fingerprint.mjs"
    [ -f "$src" ] || { log "no fingerprint script at $src; will restart"; return 0; }
    dir="$(installed_package_dir)" || { log "no existing install to fingerprint; will restart"; return 0; }
    FINGERPRINT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/pirouette-fingerprint.XXXXXX")" || return 0
    cp "$src" "$FINGERPRINT_DIR/fingerprint.mjs" || { cleanup_fingerprint; return 0; }
    OLD_FINGERPRINT="$(node "$FINGERPRINT_DIR/fingerprint.mjs" "$dir" 2>/dev/null)" || OLD_FINGERPRINT=""
    if [ -z "$OLD_FINGERPRINT" ]; then
        log "could not fingerprint $dir; will restart"
        cleanup_fingerprint
    fi
}

# True if the new install differs from the old one only in the dashboard.
ui_only_update() {
    [ -n "$OLD_FINGERPRINT" ] || return 1
    local dir new
    dir="$(installed_package_dir)" || return 1
    new="$(node "$FINGERPRINT_DIR/fingerprint.mjs" "$dir" 2>/dev/null)" || return 1
    [ "$new" = "$OLD_FINGERPRINT" ]
}

# --- install strategies ----------------------------------------------------

# npm mode: install a published spec. Retried once (transient registry
# hiccups shouldn't strand the box on the old version).
install_from_npm() {
    [ -n "$PACKAGE" ] || fail "PIROUETTE_PACKAGE not set; nothing to install"
    local attempt
    for attempt in 1 2; do
        log "npm install -g $PACKAGE (attempt $attempt) ..."
        if npm install -g "$PACKAGE" 2>&1 | tail -20; [ "${PIPESTATUS[0]}" -eq 0 ]; then
            return 0
        fi
        [ "$attempt" -eq 1 ] && { log "install failed; retrying in 5s"; sleep 5; }
    done
    fail "npm install failed twice; leaving service on the current version"
}

# git mode: clone, build in the clone (so devDependencies are present),
# pack, and install the resulting tarball. Never touches the live install
# until the final `npm install -g <tarball>`, so a build failure leaves the
# current version untouched.
install_from_git() {
    command -v git >/dev/null 2>&1 || fail "git not found; cannot build from source"
    local workdir
    workdir="$(mktemp -d "${TMPDIR:-/tmp}/pirouette-build.XXXXXX")" || fail "mktemp failed"
    # shellcheck disable=SC2064
    trap "rm -rf '$workdir'" EXIT
    local repo="$workdir/repo"

    log "cloning $GIT_URL${GIT_REF:+ (ref: $GIT_REF)} into $repo"
    if [ -n "$GIT_REF" ]; then
        # Try a shallow clone of the ref (works for branches + tags). Fall
        # back to a full clone + checkout for arbitrary commit SHAs.
        if ! git clone --depth 1 --branch "$GIT_REF" "$GIT_URL" "$repo" 2>/dev/null; then
            log "shallow clone of ref failed (likely a SHA); full clone + checkout"
            git clone "$GIT_URL" "$repo" 2>&1 | tail -5 || fail "git clone failed"
            ( cd "$repo" && git checkout --quiet "$GIT_REF" ) || fail "git checkout $GIT_REF failed"
        fi
    else
        git clone --depth 1 "$GIT_URL" "$repo" 2>&1 | tail -5 || fail "git clone failed"
    fi

    local built_ref
    built_ref="$( cd "$repo" && git rev-parse --short HEAD 2>/dev/null || echo unknown )"
    log "building $built_ref (npm ci)"
    ( cd "$repo" && npm ci 2>&1 | tail -20; [ "${PIPESTATUS[0]}" -eq 0 ] ) || fail "npm ci failed"
    log "npm run build"
    ( cd "$repo" && npm run build 2>&1 | tail -20; [ "${PIPESTATUS[0]}" -eq 0 ] ) || fail "npm run build failed"

    log "npm pack"
    local tarball
    tarball="$( cd "$repo" && npm pack --silent 2>/dev/null | tail -1 )" || fail "npm pack failed"
    [ -n "$tarball" ] && [ -f "$repo/$tarball" ] || fail "npm pack produced no tarball"

    log "npm install -g $tarball"
    npm install -g "$repo/$tarball" 2>&1 | tail -20; [ "${PIPESTATUS[0]}" -eq 0 ] || fail "npm install of built tarball failed"

    rm -rf "$workdir"
    trap - EXIT
}

# --- main ------------------------------------------------------------------

if [ -n "$GIT_URL" ]; then
    log "starting: mode=git url=$GIT_URL ref=${GIT_REF:-default} service=$SERVICE_NAME"
elif [ -n "$PACKAGE" ]; then
    log "starting: mode=npm package=$PACKAGE service=$SERVICE_NAME"
else
    fail "neither PIROUETTE_UPDATE_GIT_URL nor PIROUETTE_PACKAGE set; nothing to do"
fi

# Give the launching agent command a beat to return before we begin, so
# the transcript shows a clean hand-off ("update kicked off") rather than
# a command that appears to hang.
if [ "$SETTLE" -gt 0 ] 2>/dev/null; then
    sleep "$SETTLE"
fi

# 1. Snapshot the agent state file and the current install so both the data
#    and the binary can be put back, then install (source chosen above).
snapshot_state_file
if [ "$HEALTH_TIMEOUT" -gt 0 ] 2>/dev/null; then
    snapshot_current_install
fi
fingerprint_current_install
if [ -n "$GIT_URL" ]; then
    install_from_git
else
    install_from_npm
fi

NEW_VERSION="$(pirouette --version 2>/dev/null || echo unknown)"
log "installed pirouette version: $NEW_VERSION"

# 2a. UI-only update: the running server already serves the new dashboard
#     files, so leave it (and every agent) alone. Drop the restart notice
#     `pru self-update` left, or the next unrelated restart would act on it.
if ui_only_update; then
    log "UI-only update: server code and dependencies unchanged; not restarting '$SERVICE_NAME'. Open dashboards will offer a reload. done."
    [ -n "${PIROUETTE_DATA_DIR:-}" ] && rm -f "$PIROUETTE_DATA_DIR/self-update-notice.json"
    cleanup_fingerprint
    cleanup_backup
    exit 0
fi
cleanup_fingerprint

# 2. Restart the service. This tears down the OLD server (which persists
#    every running agent as 'shutdown' state on graceful exit) and starts
#    the NEW one, whose resumeAll() brings those agents back.
log "restarting systemd service '$SERVICE_NAME'"
if sudo systemctl restart "$SERVICE_NAME"; then
    log "restart requested; new server will resume agents on boot"
else
    fail "systemctl restart $SERVICE_NAME failed"
fi

# 3. Health confirmation. Not cosmetic: if the new build can't serve
#    /api/health, no agent got resumed, so we put the old one back rather
#    than leaving every agent dead on a crash-looping service.
if [ "$HEALTH_TIMEOUT" -le 0 ] 2>/dev/null; then
    log "health check disabled (PIROUETTE_UPDATE_HEALTH_TIMEOUT=0); done."
    exit 0
fi

if wait_for_health; then
    log "service '$SERVICE_NAME' is healthy again (version $NEW_VERSION); agents resuming. done."
    cleanup_backup
    exit 0
fi

log "WARN: '$SERVICE_NAME' did not answer /api/health within ${HEALTH_TIMEOUT}s (version $NEW_VERSION)"
if systemctl is-active --quiet "$SERVICE_NAME" && ! command -v curl >/dev/null 2>&1; then
    # No curl on the box: we can't distinguish "slow" from "broken", and
    # the unit is at least running. Don't roll back on a missing tool.
    log "curl not available for health checks; unit is active, assuming OK"
    cleanup_backup
    exit 0
fi

rollback
status=$?
cleanup_backup
exit "$status"

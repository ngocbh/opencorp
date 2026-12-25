#!/bin/bash
# The dev office: a second OpenCorp office in ~/.opencorp-dev, with a real model, that runs the code under test and a
# copy of the owner's company. It runs as the owner, with their home, so Claude Code, Codex and gh are signed in as in
# the live office. It stays up between runs. The office in ~/.opencorp is never touched: only its company and its saved
# model connection are read.
#   office.sh code                          list the OpenCorp checkouts: branch, commits past main, uncommitted files
#   office.sh up <evidence> [options]       put the code and the company under test in the dev office, (re)start it
#   office.sh tui <evidence> [opencorp args...]  open the TUI in a private tmux server
#   office.sh say <evidence> <text> [seconds]    type a message, wait for the turn to end, print the screen and cost
#   office.sh approve <evidence> [seconds]  choose Yes on the approval card on screen, then wait as `say` does
#   office.sh keys <evidence> <tmux send-keys args...>
#   office.sh screen <evidence>             print the TUI's screen
#   office.sh wait <evidence> <text> [seconds]   wait until the screen shows text (default 60 s)
#   office.sh shot <evidence> <scenario> <label>  append the screen to transcripts/<scenario>.txt
#   office.sh snap <evidence> <name> <title>  save the screen as media/<name>.png
#   office.sh rec <evidence> <name> <title>   start recording the TUI; `say` then types at a readable pace
#   office.sh cut <evidence>                end the recording: media/<name>.mp4, .png of its last screen, and check/<name>.png
#   office.sh same <evidence> <dir>         check that DIR's packages/ is the code each screenshot and video shows
#   office.sh sessions [count]              the newest sessions: id, kind, person, SOP run, status, cost, commit, result
#   office.sh api <path> [curl args...]     call the office's API on its socket
#   office.sh finish <evidence>             close the test TUI, keep the office running, check the evidence for the key
#   office.sh open [opencorp args...]       for a person: chat with the dev office in this terminal
#   office.sh stop                          stop the dev office, keep its data
# Options of up. The code is this checkout's as it is, uncommitted changes included, unless one of the first four is given:
#   --checkout DIR    the code in this folder as it is
#   --branch NAME     the same, for the worktree that has this branch; without one, the branch's last commit
#   --pr N            pull request N, fetched into ~/.opencorp-dev/pr/N
#   --base DIR        the code DIR's work started from: its merge base with origin/main, nothing uncommitted
#   --company DIR     run a copy of this company repo, uncommitted changes included (default: ~/.opencorp/company)
#   --own-flows       keep the company's own copies of the template's shared flows; by default the code under
#                     test's copies replace them, since an older copy can fail on newer code
#   --test-company    run the skill's own small test company (Olivia and Minh), not the owner's
#   --head            with --company, its last commit
#   --overlay DIR     copy DIR's files over the dev office's company, to try a setting
#   --cap USD         cost cap per session (default 0.50)
# VERIFY_CONNECTION names another model connection file than ~/.opencorp/office/connections/office.json.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
repo=$(git -C "$here" rev-parse --show-toplevel)
dev=$HOME/.opencorp-dev
connection=${VERIFY_CONNECTION:-$HOME/.opencorp/office/connections/office.json}
company='' head='' overlay='' cap=0.50 program= test_company= own_flows=
mux=(tmux -L opencorp-dev -f /dev/null)

die() { echo "office.sh: $*" >&2; exit 1; }

# Puts a commit in a clone of its own, $dev/pr/$1, so the owner's checkouts stay as they are, and runs it: $3, fetched
# from $2.
clone_at() {
  local dir=$dev/pr/$1
  mkdir -p "$dev/pr"
  [ -d "$dir/.git" ] || git clone -q --no-checkout "$repo" "$dir"
  git -C "$dir" remote set-url origin "$(git -C "$repo" remote get-url origin)"
  echo "preparing $1 ($3)" >&2
  git -C "$dir" fetch -q "$2" "$3"
  git -C "$dir" checkout -qf --detach FETCH_HEAD
  git -C "$dir" submodule update -q --init --recursive >&2
  (cd "$dir" && bun install --frozen-lockfile > /dev/null 2>&1) || die "bun install failed in $dir"
  program=$dir/packages/cli/bin/opencorp
}

use_checkout() {
  local dir
  dir=$(git -C "$1" rev-parse --show-toplevel 2>/dev/null) || die "$1 isn't a checkout"
  [ -x "$dir/packages/cli/bin/opencorp" ] || die "$dir isn't an OpenCorp checkout"
  [ -d "$dir/node_modules" ] || die "run \`bun install\` in $dir first"
  program=$dir/packages/cli/bin/opencorp
}

use_branch() {
  local dir
  git -C "$repo" show-ref -q --verify "refs/heads/$1" || die "no local branch $1; run \`office.sh code\`"
  dir=$(git -C "$repo" worktree list --porcelain | awk -v b="branch refs/heads/$1" '/^worktree /{w=substr($0,10)} $0==b{print w}')
  if [ -n "$dir" ]; then use_checkout "$dir"; else clone_at branch "$repo" "refs/heads/$1"; fi
}

use_base() {
  local dir
  dir=$(git -C "$1" rev-parse --show-toplevel 2>/dev/null) || die "$1 isn't a checkout"
  clone_at base "$dir" "$(git -C "$dir" merge-base HEAD origin/main)"
}

options() {
  while [ $# -gt 0 ]; do
    case $1 in
      --company) company=$(git -C "${2:?--company needs a folder}" rev-parse --show-toplevel) || exit 1; shift ;;
      --test-company) test_company=1 ;;
      --own-flows) own_flows=1 ;;
      --head) head=1 ;;
      --cap) cap=${2:?--cap needs USD}; shift ;;
      --checkout) use_checkout "${2:?--checkout needs a folder}"; shift ;;
      --branch) use_branch "${2:?--branch needs a name}"; shift ;;
      --base) use_base "${2:?--base needs a folder}"; shift ;;
      --pr)
        [[ ${2:-} =~ ^[0-9]+$ ]] || die "--pr needs a number"
        clone_at "$2" origin "pull/$2/head"; shift ;;
      --overlay) overlay=$(cd "${2:?--overlay needs a folder}" && pwd -P); shift ;;
      *) die "unknown option $1" ;;
    esac
    shift
  done
  [ -z "$test_company" ] || [ -z "$company" ] || die "--test-company and --company don't go together"
  [ -z "$head" ] || [ -n "$company" ] || die "--head needs --company"
  if [ -z "$company" ] && [ -z "$test_company" ]; then
    company=$(git -C "$HOME/.opencorp/company" rev-parse --show-toplevel 2>/dev/null) ||
      die "no company repo at ~/.opencorp/company; pass --company DIR or --test-company"
  fi
  [ -n "$program" ] || use_checkout "$repo"
}

# The dev office's environment: the owner's home and name, so their logins (Claude Code, Codex, gh) work as in the
# live office, and OPENCORP_HOME, so every command goes to the dev office and never to ~/.opencorp.
office_env=(PATH="$PATH" LANG=en_US.UTF-8 HOME="$HOME" USER="$(id -un)" LOGNAME="$(id -un)" OPENCORP_HOME="$dev/home")

# Runs a command for the dev office, as the owner.
as_owner() { env -i "${office_env[@]}" TERM="${TERM:-xterm-256color}" "$@"; }

# Prints the saved model connection as `onboard --provider-stdin` reads it. Older offices saved it under llm_config.
provider() {
  python3 - "$connection" <<'PY'
import json, pathlib, sys
saved = json.loads(pathlib.Path(sys.argv[1]).read_text())
print(json.dumps(saved.get("llm_config", saved)))
PY
}

commit() {
  git -C "$1" add -A
  git -C "$1" -c user.name=verify -c user.email=verify@localhost commit -q --allow-empty -m "$2"
}

# The company under test, in a few words.
company_name() {
  if [ -z "$company" ]; then echo "the skill's test company"; else
    echo "$company, $([ -n "$head" ] && echo "last commit" || echo "working tree on") $(git -C "$company" rev-parse --short HEAD)"
  fi
}

# Makes the dev office's company the one under test, as a commit on top of what is there: sessions run a company's last
# commit. The office adds the template files it lacks when it starts.
sync_company() {
  local copy=$dev/home/company
  mkdir -p "$dev/home/office" "$dev/work" "$copy"
  chmod 700 "$dev" "$dev/home" "$dev/home/office"
  [ -d "$copy/.git" ] || git -C "$copy" init -q -b main
  # Yian's own files beside each memory, which the template's .gitignore leaves out too.
  echo .yian/ > "$copy/.git/info/exclude"
  git -C "$copy" rm -rqf --ignore-unmatch .
  if [ -z "$company" ]; then
    cp -R "$here/../company/." "$copy/"
  elif [ -n "$head" ]; then
    git -C "$company" archive HEAD | tar -xf - -C "$copy"
  else
    (cd "$company" && git ls-files -coz --exclude-standard | while IFS= read -r -d '' file; do
      if [ -e "$file" ] || [ -L "$file" ]; then printf '%s\0' "$file"; fi
    done | tar -cf - --null -T -) | tar -xf - -C "$copy"
  fi
  # A company keeps its own copy of each shared flow the template gave it, and an old copy can fail on newer code.
  # So the code under test's copies replace them, as the skill's test company gets them.
  : > "$dev/template_flows"
  if [ -n "$company" ] && [ -z "$own_flows" ]; then
    local template
    template=$(git -C "$(python3 -c 'import os,sys; print(os.path.dirname(os.path.realpath(sys.argv[1])))' "$program")" rev-parse --show-toplevel)/packages/office/src/company/template
    (cd "$template" && find shared -type f) | while IFS= read -r file; do
      if [ -f "$copy/$file" ] && ! cmp -s "$template/$file" "$copy/$file"; then
        cp "$template/$file" "$copy/$file"; echo "$file" >> "$dev/template_flows"
      fi
    done
  fi
  [ -z "$overlay" ] || cp -R "$overlay/." "$copy/"
  commit "$copy" "under test: $(company_name)$([ -z "$overlay" ] || echo ", with an overlay")"
}

company_row() { as_owner "$program" doctor | grep -E '^. company ' || true; }

api() { local path=$1; shift; curl -sS --unix-socket "$dev/home/office/office.sock" "http://office$path" "$@"; }
running() { api /health 2>/dev/null | grep -q '"ok":true'; }
code_in_use() { cat "$dev/program" 2>/dev/null || die "no dev office yet; run up first"; }
need_office() { running || die "the dev office isn't running; run up first"; }

evidence_dir() {
  mkdir -p "${1:?evidence dir}"
  evidence=$(cd "$1" && pwd -P)
}

# Waits up to $2 seconds for a chat to end a turn, fail or ask, against the sessions $1 from before, and prints it.
turn() {
  local line=""
  for _ in $(seq $(($2 * 2))); do
    sleep 0.5
    line=$(api /sessions | python3 -c '
import json, sys
before = {s["id"]: s for s in json.loads(sys.argv[1])}
for s in json.load(sys.stdin):
    old = before.get(s["id"], {"turns": 0, "updated_at": ""})
    answered = s["status"] == "idle" and s["turns"] > old["turns"]
    stopped = s["status"] in ("failed", "waiting", "ended") and s["updated_at"] > old["updated_at"]
    if s["kind"] == "main" and (answered or stopped):
        print("status=%s turns=%d cost=$%.3f session=%s" % (s["status"], s["turns"], s["cost"], s["id"]))
        break' "$1")
    [ -z "$line" ] || break
  done
  sleep 1
  "${mux[@]}" capture-pane -p -t tui | grep -v '^ *$' || true
  echo "${line:-no answer in $2 s}"
  case $line in status=idle*) ;; *) return 1 ;; esac
}

# The git tree of packages/ in checkout $1 as it is on disk, uncommitted and new files included. It writes nothing there.
code_tree() {
  local tmp objects
  tmp=$(mktemp -d)
  objects=$(cd "$1" && cd "$(git rev-parse --git-common-dir)" && pwd -P)/objects
  mkdir "$tmp/objects"
  (
    cd "$1"
    export GIT_INDEX_FILE=$tmp/index GIT_OBJECT_DIRECTORY=$tmp/objects GIT_ALTERNATE_OBJECT_DIRECTORIES=$objects
    git read-tree HEAD
    git add -A -- packages
    git rev-parse "$(git write-tree):packages"
  )
  rm -rf "$tmp"
}

# Draws capture $1 as media/$2, titled $3; $4 is --video or nothing. Notes which code it shows in media/index.tsv.
render() {
  local version
  version=$(cat "$dev/version")
  bun "$here/render.mjs" "$repo" "$1" "$evidence/media/$2" "$3" "$version" ${4:+"$4"}
  printf '%s\t%s\t%s\t%s\n' "$2" "$(cat "$dev/tree")" "$version" "$3" >> "$evidence/media/index.tsv"
}

command=${1:-}
[ $# -gt 0 ] && shift
case $command in
  code)
    git -C "$repo" worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r dir; do
      echo "$(git -C "$dir" branch --show-current | grep . || echo "(no branch)") | $(git -C "$dir" rev-list --count origin/main..HEAD) commits past origin/main | $(git -C "$dir" status --porcelain -uall -- packages | wc -l | tr -d ' ') uncommitted code files | $dir"
    done
    ;;
  up)
    evidence_dir "${1:-}"; shift
    options "$@"
    [ -f "$connection" ] || die "no model connection at $connection"
    if running; then
      busy=$(api /sessions | python3 -c 'import json,sys; print(sum(s["status"] in ("busy","starting") for s in json.load(sys.stdin)))')
      [ "$busy" = 0 ] || die "$busy chat or SOP is working in the dev office; let it end, or run stop"
      as_owner "$(code_in_use)" stop > /dev/null
    fi
    "${mux[@]}" kill-server 2>/dev/null || true
    rm -f "$dev/recording"
    sync_company
    echo "$program" > "$dev/program"
    running_checkout=$(python3 -c 'import os,sys; print(os.path.dirname(os.path.realpath(sys.argv[1])))' "$program")
    running_checkout=$(git -C "$running_checkout" rev-parse --show-toplevel)
    code_tree "$running_checkout" > "$dev/tree"
    edited=$(git -C "$running_checkout" status --porcelain -uall -- packages | wc -l | tr -d ' ')
    echo "OpenCorp $(git -C "$running_checkout" rev-parse --short=8 HEAD)$([ "$edited" = 0 ] || echo " + $edited uncommitted files")" > "$dev/version"
    # With a person's devices and password listed, the dev office would refuse these requests. Only its copy loses them.
    python3 - "$dev/home/company" "$cap" <<'PY'
import pathlib, re, sys
company = pathlib.Path(sys.argv[1])
for file in company.glob("people/*/person.yaml"):
    text = file.read_text()
    if re.search(r"(?m)^kind:\s*['\"]?human", text):
        file.write_text(re.sub(r"(?m)^(devices|password_hash):.*\n(?:[ \t-].*\n)*", "", text))
config = company / "company.yaml"
text = re.sub(r"(?m)^  cost_cap_usd:.*\n", "", config.read_text())
text, found = re.subn(r"(?m)^defaults:\n", f"defaults:\n  cost_cap_usd: {sys.argv[2]}\n", text)
if found != 1:
    sys.exit("office.sh: company.yaml has no defaults: to put the cost cap in")
config.write_text(text)
PY
    commit "$dev/home/company" "dev office: no logins, cost cap $cap"
    echo '{"tcp": false}' > "$dev/home/office/hq.json"
    if [ ! -d "$dev/work/.git" ]; then
      cp -R "$here/../workspace/." "$dev/work/"
      git -C "$dev/work" init -q
      commit "$dev/work" "Cart example"
    fi
    provider | as_owner "$program" onboard --service background --provider-stdin > "$evidence/onboard.log" 2>&1 ||
      { cat "$evidence/onboard.log" >&2; die "the dev office didn't start"; }
    running || die "the dev office doesn't answer; see $dev/home/office/office.log"
    company_row | tee "$evidence/lint.txt"
    {
      echo "code: $program"
      real=$(python3 -c 'import os,sys; print(os.path.dirname(os.path.realpath(sys.argv[1])))' "$program")
      git -C "$real" log -1 --format='code commit: %h %s' 2>/dev/null || true
      real=$(git -C "$real" rev-parse --show-toplevel 2>/dev/null || true)
      if [ -n "$real" ]; then
        edits=$(git -C "$real" status --porcelain -uall -- packages)
        echo "uncommitted code files: $([ -z "$edits" ] && echo 0 || echo "$edits" | wc -l | tr -d ' ')"
        [ -z "$edits" ] || { echo "$edits" > "$evidence/uncommitted.txt"; sed -n 1,15p "$evidence/uncommitted.txt"; git -C "$real" diff HEAD -- packages > "$evidence/code.diff"; }
      fi
      echo "company: $(company_name)"
      [ ! -s "$dev/template_flows" ] || { echo "the company's own copies replaced by the code under test's:"; sed 's/^/  /' "$dev/template_flows"; }
      [ -z "$overlay" ] || { echo "overlay: $overlay"; (cd "$overlay" && find . -type f); }
      echo "model: real, capped at \$$cap a session"
      echo "agents work in: $dev/work"
    } | tee "$evidence/run.txt"
    echo "dev office up"
    ;;
  tui)
    need_office; evidence_dir "${1:-}"; shift
    "${mux[@]}" kill-server 2>/dev/null || true
    "${mux[@]}" new-session -d -s tui -x 120 -y 34 -c "$dev/work" \
      env -i "${office_env[@]}" TERM=xterm-256color COLORTERM=truecolor \
      "$(code_in_use)" "$@"
    ;;
  say)
    need_office
    text=${2:?text}
    before=$(api /sessions)
    if [ -f "$dev/recording" ]; then
      sleep 1
      python3 -c 'import sys; print("\n".join(sys.argv[1][i:i+3] for i in range(0, len(sys.argv[1]), 3)))' "$text" |
        while IFS= read -r keys; do "${mux[@]}" send-keys -t tui -l -- "$keys"; sleep 0.07; done
      sleep 1
    else
      "${mux[@]}" send-keys -t tui -l -- "$text"
    fi
    "${mux[@]}" send-keys -t tui Enter
    turn "$before" "${3:-180}"
    ;;
  approve)
    need_office
    "${mux[@]}" capture-pane -p -t tui | grep -Eq "^ *┃ +Yes .* No " || die "no approval card is on screen"
    before=$(api /sessions)
    # The card opens on No, the last choice; Right wraps to Yes.
    "${mux[@]}" send-keys -t tui Right
    sleep 0.5
    "${mux[@]}" send-keys -t tui Enter
    turn "$before" "${2:-180}"
    ;;
  keys) shift; "${mux[@]}" send-keys -t tui "$@" ;;
  screen) "${mux[@]}" capture-pane -p -t tui ;;
  wait)
    for _ in $(seq $((${3:-60} * 5))); do
      if "${mux[@]}" capture-pane -p -t tui | grep -qF -- "$2"; then exit 0; fi
      sleep 0.2
    done
    "${mux[@]}" capture-pane -p -t tui >&2
    die "the screen never showed: $2"
    ;;
  shot)
    evidence_dir "${1:-}"
    mkdir -p "$evidence/transcripts"
    { printf '\n=== %s  %s\n' "$(date +%T)" "${3:?label}"; "${mux[@]}" capture-pane -p -t tui | grep -v '^ *$'; } |
      tee -a "$evidence/transcripts/${2:?scenario}.txt"
    ;;
  snap)
    evidence_dir "${1:-}"
    [[ ${2:-} =~ ^[a-z0-9-]+$ ]] || die "a name is lowercase letters, digits and dashes"
    mkdir -p "$evidence/media"
    python3 "$here/capture.py" opencorp-dev tui "$evidence/media/$2.jsonl" --once
    render "$evidence/media/$2.jsonl" "$2" "${3:?title}"
    echo "$evidence/media/$2.png"
    ;;
  rec)
    evidence_dir "${1:-}"
    [[ ${2:-} =~ ^[a-z0-9-]+$ ]] || die "a name is lowercase letters, digits and dashes"
    : "${3:?title}"
    [ ! -f "$dev/recording" ] || die "already recording; run cut first"
    "${mux[@]}" has-session -t tui 2>/dev/null || die "open the TUI first"
    mkdir -p "$evidence/media"
    nohup python3 "$here/capture.py" opencorp-dev tui "$evidence/media/$2.jsonl" > /dev/null 2>&1 &
    printf '%s\n%s\n%s\n' "$!" "$2" "$3" > "$dev/recording"
    sleep 1
    ;;
  cut)
    evidence_dir "${1:-}"
    [ -f "$dev/recording" ] || die "nothing is recording"
    { read -r pid; read -r name; read -r title; } < "$dev/recording"
    kill "$pid" 2>/dev/null || true
    while kill -0 "$pid" 2>/dev/null; do sleep 0.1; done
    rm "$dev/recording"
    render "$evidence/media/$name.jsonl" "$name" "$title" --video
    echo "$evidence/media/$name.mp4 $(ffprobe -v error -show_entries format=duration -of csv=p=0 "$evidence/media/$name.mp4")s $(du -h "$evidence/media/$name.mp4" | cut -f1)"
    echo "$evidence/media/$name.png"
    mkdir -p "$evidence/check"
    ffmpeg -nostdin -v error -y -i "$evidence/media/$name.mp4" -vf "fps=1/3,scale=800:-1,tile=2x5" -frames:v 1 "$evidence/check/$name.png"
    echo "look at it: $evidence/check/$name.png (a frame every 3 s)"
    ;;
  same)
    evidence_dir "${1:-}"
    now=$(code_tree "${2:?a checkout}")
    while IFS=$'\t' read -r name tree version title; do
      echo "$([ "$tree" = "$now" ] && echo "same code " || echo "OTHER code") $name ($version): $title"
    done < "$evidence/media/index.tsv"
    ;;
  sessions)
    need_office
    api /sessions | python3 -c '
import json, sys
newest = sorted(json.load(sys.stdin), key=lambda s: s["created_at"], reverse=True)
for s in newest[:int(sys.argv[1])]:
    print(s["id"], s["kind"], "@" + s["person"], s["name"] or "-", s["status"], "$%.3f" % s["cost"],
          s["repo_commit"][:7], (s["result"] or "").split("\n")[0][:100])' "${1:-5}"
    ;;
  api) need_office; api "$@" ;;
  finish)
    evidence_dir "${1:-}"
    "${mux[@]}" kill-server 2>/dev/null || true
    cp "$dev/home/office/office.log" "$evidence/office.log" 2>/dev/null || true
    python3 - "$connection" "$evidence" <<'PY'
import json, pathlib, sys
saved = json.loads(pathlib.Path(sys.argv[1]).read_text())
key = saved.get("llm_config", saved).get("api_key")
found = [str(f) for f in pathlib.Path(sys.argv[2]).rglob("*") if key and f.is_file() and key.encode() in f.read_bytes()]
if found:
    sys.exit("office.sh: the model key is in the evidence, delete: " + ", ".join(found))
PY
    echo "evidence: $evidence"
    echo "dev office $(running && echo "still running" || echo "not running")"
    ;;
  open)
    need_office
    cd "$dev/work"
    as_owner "$(code_in_use)" "$@"
    ;;
  stop)
    "${mux[@]}" kill-server 2>/dev/null || true
    as_owner "$(code_in_use)" stop
    ;;
  *) sed -n '2,32p' "$0"; exit 2 ;;
esac

#!/usr/bin/env python3
"""Saves what a tmux pane shows, with its colors, each time it changes. office.sh starts and stops it.

capture.py <tmux socket name> <session> <out.jsonl> [--once]
Each line is {"t": seconds since the start, "screen": the pane with ANSI colors}. SIGTERM ends it, after a last look.
"""
import json
import signal
import subprocess
import sys
import time

socket, session, out = sys.argv[1:4]
done = False


def stop(*_):
    global done
    done = True


signal.signal(signal.SIGTERM, stop)
start, last = time.time(), None
with open(out, "w") as log:
    while True:
        ending = done or "--once" in sys.argv
        shown = subprocess.run(["tmux", "-L", socket, "-f", "/dev/null", "capture-pane", "-e", "-p", "-t", session],
                               capture_output=True, text=True)
        if shown.returncode == 0 and (shown.stdout != last or ending):
            last = shown.stdout
            log.write(json.dumps({"t": round(time.time() - start, 3), "screen": last}) + "\n")
            log.flush()
        if ending or shown.returncode != 0:
            break
        time.sleep(0.1)

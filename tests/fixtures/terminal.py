"""Runs a command on a terminal of its own and prints what the terminal shows.

terminal.py [--ctrl-X] command...   With --ctrl-c or --ctrl-\\, types that once the terminal shows "ready".
"""
import os
import pty
import sys
import time

args = sys.argv[1:]
interrupt = {"--ctrl-c": b"\x03", "--ctrl-\\": b"\x1c"}.get(args[0])
if interrupt:
    args = args[1:]

pid, terminal = pty.fork()
if pid == 0:
    os.execvp(args[0], args)

shown = b""
status = None
while True:
    try:
        data = os.read(terminal, 65536)
    except OSError:
        # Linux: nobody has the terminal open. The command may still run, with its output elsewhere.
        ended, status = os.waitpid(pid, os.WNOHANG)
        if ended:
            break
        status = None
        time.sleep(0.02)
        continue
    if not data:
        break
    shown += data
    if interrupt and b"ready" in shown:
        os.write(terminal, interrupt)
        interrupt = None

if status is None:
    _, status = os.waitpid(pid, 0)
sys.stdout.buffer.write(shown)
sys.stdout.flush()
sys.exit(os.waitstatus_to_exitcode(status) % 256)

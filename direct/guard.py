"""Ends the processes it was told about once whoever started it closes its input or is gone.

What a Windows job that kills on close gives the dedicated browser, for a system without one:
the browser must not outlive the request that opened it, however that request ends. Process
ids arrive one per line; the end of the input is the signal.
"""

import os
import signal
import subprocess
import sys
import time


def table():
    """pid -> (parent, state, start) for this user's processes."""
    try:
        text = subprocess.run(["/bin/ps", "-x", "-o", "pid=,ppid=,stat=,lstart="], stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, timeout=10).stdout.decode("ascii", "replace")
    except (OSError, subprocess.SubprocessError):
        return {}
    rows = {}
    for line in text.splitlines():
        parts = line.split(None, 3)
        if len(parts) == 4 and parts[0].isdigit() and parts[1].isdigit():
            rows[int(parts[0])] = (int(parts[1]), parts[2], parts[3].strip())
    return rows


def running(rows, pid, started=None):
    row = rows.get(pid)
    return bool(row) and not row[1].startswith("Z") and (started is None or row[2] == started)


def main():
    for name in ("SIGINT", "SIGHUP"):
        signal.signal(getattr(signal, name), signal.SIG_IGN)
    known = {}
    for line in sys.stdin.buffer:
        try:
            pid = int(line)
        except ValueError:
            continue
        row = table().get(pid)
        if row:
            # A number alone may belong to someone else by the time it is used.
            known[pid] = row[2]
    rows = table()
    doomed = {pid: started for pid, started in known.items() if running(rows, pid, started)}
    grew = bool(doomed)
    while grew:  # and whatever they started
        grew = False
        for pid, (parent, _, started) in rows.items():
            if parent in doomed and pid not in doomed and pid != os.getpid():
                doomed[pid] = started
                grew = True
    for sign, patience in ((signal.SIGTERM, 3), (signal.SIGKILL, 2)):
        if not doomed:
            return
        for pid in doomed:
            try:
                os.kill(pid, sign)
            except OSError:
                pass
        deadline = time.monotonic() + patience
        while True:
            rows = table()
            doomed = {pid: started for pid, started in doomed.items() if running(rows, pid, started)}
            if not doomed or time.monotonic() >= deadline:
                break
            time.sleep(.1)


if __name__ == "__main__":
    main()

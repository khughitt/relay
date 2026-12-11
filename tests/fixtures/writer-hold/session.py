#!/usr/bin/env python3
"""A disposable process for Relay's writer-hold proof (tests/serve/writer-hold-proof.test.js).

    session.py SOCKET LIFELINE_PID --comm NAME   a writer session: renames itself NAME (the
                                                 harness Relay's ancestry walk looks for)
    session.py SOCKET LIFELINE_PID --detach      the local user: double-forks out of the
                                                 caller's process tree, so Relay resolves its
                                                 children as outside every agent session

Either way it serves one JSON request per connection on SOCKET and runs each command as its
own child, as a harness runs its tools and hooks:

    {"argv": [...], "env": {...}, "cwd": DIR, "input": TEXT, "timeout": S} -> {"rc", "stdout", "stderr"}
    (a writer named claude adds CLAUDE_PID, its own pid, as Claude Code does)
    {"spawn": [...], "env": {...}}                                       -> {"pid"}  (left running)
    {"kill": PID}                                                        -> {"killed"}

It exits, killing what it spawned, on TERM, INT, or when LIFELINE_PID is gone.
"""
import json
import os
import signal
import socket
import subprocess
import sys
import threading
import time

SOCKET, LIFELINE = sys.argv[1], int(sys.argv[2])
MODE = sys.argv[3]
# Claude Code exports its own pid to every child as CLAUDE_PID; Tasks records it as a claim's pid.
EXPORTED = {'CLAUDE_PID': str(os.getpid())} if MODE == '--comm' and sys.argv[4] == 'claude' else {}
spawned: dict[int, subprocess.Popen] = {}


def shutdown(*_):
    for child in spawned.values():
        if child.poll() is None:
            child.kill()
    try:
        os.unlink(SOCKET)
    except FileNotFoundError:
        pass
    os._exit(0)


def lifeline():
    while True:
        try:
            os.kill(LIFELINE, 0)
        except ProcessLookupError:
            shutdown()
        time.sleep(0.5)


def answer(request: dict) -> dict:
    if 'kill' in request:
        child = spawned.pop(int(request['kill']), None)
        if child is not None and child.poll() is None:
            child.kill()
            child.wait(5)
        return {'killed': child is not None}
    if 'spawn' in request:
        child = subprocess.Popen(request['spawn'], env={**request['env'], **EXPORTED}, stdin=subprocess.DEVNULL,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        spawned[child.pid] = child
        return {'pid': child.pid}
    try:
        out = subprocess.run(request['argv'], env={**request['env'], **EXPORTED}, cwd=request.get('cwd'), input=request.get('input', ''),
                             capture_output=True, text=True, timeout=request.get('timeout', 60))
        return {'rc': out.returncode, 'stdout': out.stdout, 'stderr': out.stderr}
    except subprocess.TimeoutExpired as error:
        return {'rc': 124, 'stdout': error.stdout or '', 'stderr': f'timed out after {error.timeout} s'}


def serve():
    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    threading.Thread(target=lifeline, daemon=True).start()
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(SOCKET + '.tmp')
    server.listen(16)
    os.rename(SOCKET + '.tmp', SOCKET)  # the caller waits for SOCKET: it appears listening
    while True:
        conn, _ = server.accept()
        with conn:
            data = b''
            while not data.endswith(b'\n'):
                chunk = conn.recv(65536)
                if not chunk:
                    break
                data += chunk
            if not data:
                continue
            try:
                reply = answer(json.loads(data))
            except Exception as error:  # report, keep serving
                reply = {'error': f'{type(error).__name__}: {error}'}
            conn.sendall((json.dumps(reply) + '\n').encode())


if MODE == '--comm':
    with open('/proc/self/comm', 'w') as comm:
        comm.write(sys.argv[4])
    serve()
elif MODE == '--detach':
    if os.fork():
        os._exit(0)
    os.setsid()
    if os.fork():
        os._exit(0)
    with open(SOCKET + '.pid', 'w') as pid:  # the caller reaps this pid
        pid.write(str(os.getpid()))
    devnull = os.open(os.devnull, os.O_RDWR)
    for fd in (0, 1, 2):
        os.dup2(devnull, fd)
    serve()
else:
    sys.exit(f'session.py: unknown mode {MODE}')

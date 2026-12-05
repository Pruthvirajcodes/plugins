import json
import os
import socket
import sys

sock_path, status_path, mode, hold_bytes = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4])
received = bytearray()


def report(state):
    tmp = status_path + ".tmp"
    lines = bytes(received).split(b"\n")
    complete = lines[:-1]
    with open(tmp, "w") as out:
        json.dump(
            {
                "state": state,
                "total": len(received),
                "newline": b"\n" in received,
                "lines": [line[:200].decode("utf-8", "replace") for line in complete],
                "cancels": sum(1 for line in complete if line.startswith(b'{"cancel":')),
            },
            out,
        )
    os.replace(tmp, status_path)


server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
server.bind(sock_path)
os.chmod(sock_path, 0o600)
server.listen(4)
report("listening")
sys.stdout.write("ready\n")
sys.stdout.flush()
conn, _ = server.accept()
report("connected")
if mode in ("hold", "hold-again"):
    while len(received) < hold_bytes:
        chunk = conn.recv(min(65536, hold_bytes - len(received)))
        if not chunk:
            break
        received.extend(chunk)
    report("held")
    sys.stdin.readline()
answered = 0
while True:
    chunk = conn.recv(1 << 20)
    if not chunk:
        break
    received.extend(chunk)
    if mode == "answer":
        complete = bytes(received).split(b"\n")[:-1]
        for line in complete[answered:]:
            request = json.loads(line)
            if "cancel" in request:
                reply = {"req_id": request["cancel"], "exit": 130, "out": "", "err": "cancelled\n", "code": "interrupted"}
                conn.sendall((json.dumps(reply) + "\n").encode("utf-8"))
        answered = len(complete)
    if mode in ("lines", "answer"):
        report("reading")
conn.close()
report("closed")
if mode == "hold-again":
    again, _ = server.accept()
    report("reconnected")
    pending = bytearray()
    while b"\n" not in pending:
        chunk = again.recv(1 << 20)
        if not chunk:
            break
        pending.extend(chunk)
    if b"\n" in pending:
        request = json.loads(bytes(pending).split(b"\n")[0])
        reply = {"req_id": request["req_id"], "exit": 0, "out": "second\n", "err": ""}
        again.sendall((json.dumps(reply) + "\n").encode("utf-8"))
        report("answered")
    while again.recv(1 << 20):
        pass
    again.close()
    report("closed-again")

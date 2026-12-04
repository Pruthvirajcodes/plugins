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
if mode == "hold":
    while len(received) < hold_bytes:
        chunk = conn.recv(min(65536, hold_bytes - len(received)))
        if not chunk:
            break
        received.extend(chunk)
    report("held")
    sys.stdin.readline()
while True:
    chunk = conn.recv(1 << 20)
    if not chunk:
        break
    received.extend(chunk)
    if mode == "lines":
        report("reading")
conn.close()
report("closed")

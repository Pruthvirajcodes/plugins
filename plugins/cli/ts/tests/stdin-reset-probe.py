import json, os, select, socket, struct, subprocess, sys, time
exe, data_dir, build, session = sys.argv[1:5]
listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
listener.bind(("127.0.0.1", 0))
listener.listen(1)
feeder = socket.create_connection(listener.getsockname())
child_end, _ = listener.accept()
listener.close()
env = dict(os.environ, ARDIA_DATA_DIR=data_dir, ARDIA_BROWSE_BUILD=build, ARDIA_TEST_STDIO_DEADLINE_MS="5000")
proc = subprocess.Popen([exe, "browse", "--session", session, "stdio"], stdin=child_end.fileno(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env)
child_end.close()
big = json.dumps({"id": "big", "argv": ["get", "title"], "stdin": "x" * (4 * 1024 * 1024)})
click = json.dumps({"id": "m", "argv": ["click", "#buy"]})
feeder.sendall((big + "\n" + click + "\n{not json\n").encode())
seen = b""
deadline = time.monotonic() + 20
while b"invalid JSON line on stdin" not in seen:
    left = deadline - time.monotonic()
    if left <= 0 or not select.select([proc.stdout], [], [], left)[0]:
        proc.kill()
        sys.stdout.write(json.dumps({"code": None, "out": seen.decode(errors="replace"), "stuck": "the client never parsed every line"}) + "\n")
        sys.exit(0)
    chunk = os.read(proc.stdout.fileno(), 65536)
    if not chunk:
        break
    seen += chunk
sys.stdout.write("ready\n")
sys.stdout.flush()
sys.stdin.readline()
feeder.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
feeder.close()
try:
    rest, _ = proc.communicate(timeout=20)
except subprocess.TimeoutExpired:
    proc.kill()
    rest, _ = proc.communicate()
sys.stdout.write(json.dumps({"code": proc.returncode, "out": (seen + rest).decode(errors="replace")}) + "\n")

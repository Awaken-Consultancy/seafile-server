#!/usr/bin/env python3
"""Patch the official image's startup scripts at build time. Fails the build if upstream changed them."""
import sys


def patch(path, old, new):
    s = open(path).read()
    if s.count(old) != 1:
        sys.exit(f"patch_image: expected exactly one match in {path} for {old!r}")
    open(path, "w").write(s.replace(old, new))


# Upstream runs start.py in the background and then idles forever, so a failed start
# (DB not ready, seaf-server crash) leaves a running container that serves nothing and
# never trips the compose restart policy. Exit with start.py instead.
patch("/scripts/enterpoint.sh",
      """while [ 1 ]; do
    sleep 60 &
    wait $!
done""",
      """START_PID=$!
wait $START_PID
code=$?
log "start.py exited with $code, stopping the container so the restart policy can recover it."
exit $(( code == 0 ? 1 : code ))""")

patch("/scripts/start.py",
      "    print('seafile server is running now.')\n",
      "    print('seafile server is running now.')\n"
      "    call('python3 /scripts/ensure_indexes.py', check_call=False)\n")

# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
"""Internet connections that a process and its children hold open and did not accept on one of their own listeners.

Usage: open-connections.py PID. Reads /proc only: the sockets each process holds, and the kernel's tables of them.
"""
import json
import os
import re
import socket
import struct
import sys

LISTEN = "0A"
TABLES = (("tcp", "inet"), ("tcp6", "inet6"), ("udp", "inet"), ("udp6", "inet6"))


def tree(root):
    parents = {}
    for name in os.listdir("/proc"):
        if name.isdigit():
            try:
                with open(f"/proc/{name}/stat") as stat:
                    parents[int(name)] = int(stat.read().rsplit(")", 1)[1].split()[1])
            except OSError:
                pass  # The process ended while the list was read.
    found, grew = {root}, True
    while grew:
        more = {pid for pid, parent in parents.items() if parent in found} - found
        found |= more
        grew = bool(more)
    return found


def sockets(pids):
    held = set()
    for pid in pids:
        try:
            names = os.listdir(f"/proc/{pid}/fd")
        except FileNotFoundError:
            continue  # The process ended.
        for name in names:
            try:
                hit = re.fullmatch(r"socket:\[(\d+)\]", os.readlink(f"/proc/{pid}/fd/{name}"))
            except FileNotFoundError:
                continue  # The descriptor was closed.
            if hit:
                held.add(hit.group(1))
    return held


def endpoint(text, family):
    address, port = text.split(":")
    words = [struct.pack("<I", int(address[i:i + 8], 16)) for i in range(0, len(address), 8)]
    return socket.inet_ntop(socket.AF_INET if family == "inet" else socket.AF_INET6, b"".join(words)), int(port, 16)


def main(root):
    held = sockets(tree(root))
    rows = []
    for table, family in TABLES:
        with open(f"/proc/{root}/net/{table}") as lines:
            for line in list(lines)[1:]:
                part = line.split()
                if part[9] in held:
                    rows.append((table[:3], family, endpoint(part[1], family), endpoint(part[2], family), part[3]))
    listeners = {local[1] for kind, _, local, _, state in rows if kind == "tcp" and state == LISTEN}
    print(json.dumps([
        {"family": family, "address": remote[0], "port": remote[1]}
        for kind, family, local, remote, _ in rows
        if remote[1] != 0 and not (kind == "tcp" and local[1] in listeners)
    ]))


main(int(sys.argv[1]))

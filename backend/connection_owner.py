"""Only the account that started this server gets an answer from it.

The server has no password, and a loopback port is open to every account logged
in to the computer. A colleague on the same machine could forward it to their
own browser, then see these datasets and drive this person's Assistant on this
person's sign-in. So every new connection is checked before any of it is read.
There is nothing to type, no link and no token.

THE CHECK. The kernel records which account created every TCP socket, and no
account can create one under another's name. A connection passes if the client's
end belongs to the account that owns the listening socket, or to root, which can
read this person's files anyway and is how `kubectl port-forward` normally
arrives.

A forward counts as whoever opened it. VS Code's server and the `sshd` of a
login run as the person logged in, so this person's own forward passes and a
colleague's does not.

TWO WAYS TO ASK. NETLINK_SOCK_DIAG takes a question about one connection and
answers it directly, however many sockets the computer has. `/proc/net/tcp`
holds the same facts as a listing to read through, which takes longer the more
sockets there are, so it is for a kernel that does not take the
question. Which one is settled when the server starts, by asking about its own
listening socket, and not by the answer to a connection: a kernel without the
diagnostic module says ENOENT to everything, the same as "no such socket".

WHEN THE ANSWER CAN BE BELIEVED. Only for a socket connected right now. A client
can send a request and hang up before the server gets to it: the request stays
in the queue, readable, and would run with nobody behind it. There are two ways
to use that to borrow an identity, which is why the rules are this strict.

  * Send, then close. A closed socket is reported as root's until it goes away.
    So only ESTABLISHED counts.
  * Send, then reset. The socket goes at once, and whichever connection takes
    that port next is what gets reported. So the server's end must be alive too:
    getpeername() fails once a connection has been reset. It is asked AFTER the
    kernel's answer, because a connection still alive then was alive when the
    answer was given, and a port cannot change hands while it is.
"""
from __future__ import annotations

import errno
import os
import socket
import struct

_NETLINK_SOCK_DIAG = 4
_SOCK_DIAG_BY_FAMILY = 20
_NLM_F_REQUEST = 1
_NLMSG_ERROR = 2
_NLMSG_HEADER = 16
#: Within struct inet_diag_msg.
_STATE_AT = 1
_UID_AT = 64

_TABLE = "/proc/net/tcp"
#: A client holding an IPv6 socket is listed here, under the v4-in-v6 form of
#: its address, even though the server sees plain IPv4.
_TABLE_V6 = "/proc/net/tcp6"

_ESTABLISHED = "01"
_LISTEN = "0A"
_ROOT = 0
#: The far end of a listening socket.
_NOBODY = ("0.0.0.0", 0)

#: Says nothing about whose server it is or what it holds.
_MESSAGE = b"This PointillViz answers only the account that started it.\n"
_REFUSAL = (b"HTTP/1.1 403 Forbidden\r\n"
            b"Content-Type: text/plain; charset=utf-8\r\n"
            b"Content-Length: %d\r\n"
            b"Connection: close\r\n\r\n%s" % (len(_MESSAGE), _MESSAGE))

#: Accounts already reported in the server's terminal: one line each, however
#: many times they try.
_reported = set()


def _ask_kernel(local, remote):
    """(state, account) of the one socket with these two ends, or None if there
    is none. A client holding an IPv6 socket is found by this question too."""
    sock_id = (struct.pack("!HH", local[1], remote[1])
               + socket.inet_aton(local[0]) + bytes(12)
               + socket.inet_aton(remote[0]) + bytes(12)
               + struct.pack("=I", 0)       # on any interface
               + b"\xff" * 8)               # no cookie
    body = struct.pack("=BBBBI", socket.AF_INET, socket.IPPROTO_TCP, 0, 0, 0xFFFFFFFF) + sock_id
    header = struct.pack("=IHHII", _NLMSG_HEADER + len(body), _SOCK_DIAG_BY_FAMILY,
                         _NLM_F_REQUEST, 1, 0)
    with socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, _NETLINK_SOCK_DIAG) as kernel:
        kernel.settimeout(1)
        kernel.send(header + body)
        reply = kernel.recv(8192)
    if struct.unpack_from("=H", reply, 4)[0] == _NLMSG_ERROR:
        code = -struct.unpack_from("=i", reply, _NLMSG_HEADER)[0]
        if code == errno.ENOENT:
            return None
        raise OSError(code, os.strerror(code))
    return (f"{reply[_NLMSG_HEADER + _STATE_AT]:02X}",
            struct.unpack_from("=I", reply, _NLMSG_HEADER + _UID_AT)[0])


def _word(packed: bytes) -> str:
    """Four address bytes as the table prints them: one number, in this machine's byte order."""
    return "%08X" % struct.unpack("=I", packed)[0]


def _v4(address) -> str:
    return f"{_word(socket.inet_aton(address[0]))}:{address[1]:04X}"


def _v4_in_v6(address) -> str:
    mapped = "0" * 16 + _word(b"\x00\x00\xff\xff") + _word(socket.inet_aton(address[0]))
    return f"{mapped}:{address[1]:04X}"


def _lookup(path, local, remote):
    """(state, account) of the one socket with these two ends, or None if it is not listed."""
    with open(path, encoding="ascii", errors="replace") as table:
        for line in table:
            row = line.split()
            if len(row) > 7 and row[1] == local and row[2] == remote:
                return row[3], int(row[7])
    return None


def _asked(server, client):
    return _ask_kernel(client, server)


def _listed(server, client):
    # The table is read a page at a time while it changes, so one reading can
    # miss an entry. Refusing is the end of that connection, so look twice.
    for _ in range(2):
        found = _lookup(_TABLE, _v4(client), _v4(server))
        if found is None:
            try:
                found = _lookup(_TABLE_V6, _v4_in_v6(client), _v4_in_v6(server))
            except FileNotFoundError:
                pass
        if found is not None:
            return found
    return None


#: How a connection's other end is found. Settled by listener_owner().
_client_end = _listed


def listener_owner(address):
    """The account that owns this listening socket, or None if the kernel does
    not say. Settles how connections are looked up from here on."""
    global _client_end
    try:
        found = _ask_kernel(address, _NOBODY)
    except Exception:                                           # noqa: BLE001
        found = None
    if found and found[0] == _LISTEN:
        _client_end = _asked
        return found[1]
    _client_end = _listed
    try:
        found = _lookup(_TABLE, _v4(address), _v4(_NOBODY))
    except (OSError, ValueError):
        return None
    return found[1] if found and found[0] == _LISTEN else None


def connection_owner(request, client_address):
    """The account holding the client's end of this connection, or None if the
    answer cannot be believed for it (see the top of this file)."""
    found = _client_end(request.getsockname(), client_address)
    if found is None or found[0] != _ESTABLISHED:
        return None
    request.getpeername()
    return found[1]


def _refuse(request):
    """Say why, without waiting for anybody."""
    try:
        request.setblocking(False)
        request.send(_REFUSAL)
        # Closing a socket with unread input resets the connection, and the
        # reply can go with it.
        request.recv(65536)
    except OSError:
        pass


def _report(uid):
    if uid in _reported:
        return
    _reported.add(uid)
    try:
        print(f"PointillViz: refused a connection from another account (uid {uid})", flush=True)
    except (OSError, ValueError):       # a terminal that has gone away
        pass


def admit(request, client_address, owner_uid) -> bool:
    """Whether to serve this connection. No answer is a no."""
    if owner_uid is None:
        return True
    try:
        uid = connection_owner(request, client_address)
    except Exception:                                           # noqa: BLE001
        uid = None
    if uid in (owner_uid, _ROOT):
        return True
    # A client that hung up has no owner to name, and browsers do that all the
    # time when a request is cancelled.
    if uid is not None:
        _report(uid)
    _refuse(request)
    return False

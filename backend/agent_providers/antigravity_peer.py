"""Peer identity for Antigravity's Unix-domain loopback — who is on the other
end of the socket. Self-contained: nothing here depends on the rest of
`antigravity_cli.py`, which uses it. Provider-local: nothing else in
PointillViz uses this, and nothing here is written to be reused by Claude or
Codex, which trust their loopback by a bearer token instead — a completely
different, HTTP-shaped trust model with no process identity in it at all.

THE BOUNDARY: not "only the MCP server", which name, command line and
ancestry cannot establish (a shell command `agy` runs on the model's behalf
is equally its descendant) — but "only THIS SESSION'S process family", on
THIS machine's OWN user. Two checks, not equally hard:

  THE UID CHECK IS THE HARD BOUNDARY. The connecting process must run as
  the SAME OS user as this PointillViz server. Verified with a real
  syscall (SO_PEERCRED / LOCAL_PEERCRED), never inferred from the socket's
  file permissions or a "random-looking" path: a random path or file mode
  is not access control by itself, and this code does not lean on either.

  THE PROCESS-INSTANCE CHECK IS DEFENSE IN DEPTH, STATED AS SUCH. It asks
  whether the peer descends from the SPECIFIC `agy` process this session
  spawned — bound to that process's start time, at microsecond resolution
  on macOS (`libproc`, no subprocess) and clock-tick resolution on Linux
  (`/proc/<pid>/stat`, no subprocess) — never a second-granularity `ps
  -o lstart=` text comparison.

  WHAT THIS STILL DOES NOT CLOSE, said outright rather than implied by
  silence: intermediate hops are walked by their REPORTED parent id at
  VERIFICATION TIME, not bound to a start time recorded when each hop was
  actually spawned — this code did not spawn them and has no earlier
  record to check them against. A hop's own start time is required to be
  AT OR AFTER the root's, which rules out an unrelated process that merely
  reused a pid number before the root existed, but a sufficiently fast
  pid-reuse race within the verification window itself is not excluded.
  Any lookup failure, at any hop, REFUSES — it is never read as "assume
  fine".

A macOS CAVEAT: on some macOS versions, `LOCAL_PEERPID` has a documented
history of returning a STALE pid immediately after `accept()`. This module
does not work around that — there is no portable, verified fix to apply — but
the design does not depend on `LOCAL_PEERPID` alone the way a naive
implementation might: `verify_peer` also requires `LOCAL_PEERCRED`'s uid to
match this server's own user (a separate call, a separate value, checked
first) before the pid it got from `LOCAL_PEERPID` is used for anything, so
a stale pid from a WRONG user is still refused on the uid check alone. A
stale pid from the RIGHT user, on an affected OS version, is the residual
risk this paragraph exists to name rather than hide.
"""

from __future__ import annotations

import socket
import struct
import sys

#: How many hops the ancestry walk follows before giving up and refusing.
#: Bounds the cost of a corrupted or cyclic parent chain; no real process
#: tree this app spawns is anywhere near this deep.
MAX_ANCESTRY_DEPTH = 32


class _ProcInstance:
    """One process, AT THE MOMENT IT WAS LOOKED UP: pid, ppid, and a
    platform-native comparable start-time key (not necessarily seconds —
    only ever compared to another key from the same platform's lookup)."""

    __slots__ = ("pid", "ppid", "start_key")

    def __init__(self, pid, ppid, start_key):
        self.pid = pid
        self.ppid = ppid
        self.start_key = start_key


def _proc_instance_linux(pid):
    """`/proc/<pid>/stat`: ppid (field 4) and starttime in clock ticks since
    boot (field 22) — no subprocess, and far finer-grained than a
    second-precision timestamp. `comm` (field 2) is parenthesised and may
    itself contain spaces or parentheses, so fields are located from the
    LAST `)` rather than by a naive split.
    """
    try:
        with open(f"/proc/{pid}/stat", encoding="utf-8", errors="replace") as fh:
            line = fh.read()
        rest = line[line.rindex(")") + 2:].split()
        ppid = int(rest[1])          # field 4
        starttime = int(rest[19])    # field 22
        return _ProcInstance(pid, ppid, starttime)
    except (OSError, ValueError, IndexError):
        return None


#: Loaded once, lazily — importing `ctypes` costs nothing, but resolving
#: `libproc.dylib` on every lookup would. `None` until the first macOS call;
#: left `False` permanently if resolution itself ever fails, so a transient
#: failure is not retried into a slow path on every single peer check.
_LIBPROC = None


def _proc_instance_darwin(pid):
    """`libproc`'s `proc_pidinfo(PROC_PIDTBSDINFO)`: ppid and start time at
    MICROSECOND resolution, via one ctypes call — no `ps` subprocess, no
    text parsing, no second-granularity rounding. Struct layout as declared
    in the macOS SDK header (MacOSX.sdk/usr/include/sys/proc_info.h).
    """
    global _LIBPROC
    if _LIBPROC is None:
        try:
            import ctypes
            import ctypes.util
            path = ctypes.util.find_library("proc")
            if not path:
                _LIBPROC = False
            else:
                lib = ctypes.CDLL(path)
                lib.proc_pidinfo.restype = ctypes.c_int
                lib.proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_int,
                                             ctypes.c_uint64, ctypes.c_void_p,
                                             ctypes.c_int]
                _LIBPROC = lib
        except OSError:
            _LIBPROC = False
    if not _LIBPROC:
        return None

    import ctypes

    class _ProcBsdInfo(ctypes.Structure):
        _fields_ = [
            ("pbi_flags", ctypes.c_uint32), ("pbi_status", ctypes.c_uint32),
            ("pbi_xstatus", ctypes.c_uint32), ("pbi_pid", ctypes.c_uint32),
            ("pbi_ppid", ctypes.c_uint32), ("pbi_uid", ctypes.c_uint32),
            ("pbi_gid", ctypes.c_uint32), ("pbi_ruid", ctypes.c_uint32),
            ("pbi_rgid", ctypes.c_uint32), ("pbi_svuid", ctypes.c_uint32),
            ("pbi_svgid", ctypes.c_uint32), ("rfu_1", ctypes.c_uint32),
            ("pbi_comm", ctypes.c_char * 16),
            ("pbi_name", ctypes.c_char * 32),
            ("pbi_nfiles", ctypes.c_uint32), ("pbi_pgid", ctypes.c_uint32),
            ("pbi_pjobc", ctypes.c_uint32), ("e_tdev", ctypes.c_uint32),
            ("e_tpgid", ctypes.c_uint32), ("pbi_nice", ctypes.c_int32),
            ("pbi_start_tvsec", ctypes.c_uint64),
            ("pbi_start_tvusec", ctypes.c_uint64),
        ]

    PROC_PIDTBSDINFO = 3
    buf = _ProcBsdInfo()
    try:
        n = _LIBPROC.proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, ctypes.byref(buf),
                                  ctypes.sizeof(buf))
    except OSError:
        return None
    if n <= 0:
        return None
    start_key = buf.pbi_start_tvsec * 1_000_000 + buf.pbi_start_tvusec
    return _ProcInstance(pid, buf.pbi_ppid, start_key)


def proc_instance(pid):
    """The one process-instance lookup this module uses. `None` — never a
    guess — on any unsupported platform or any failure."""
    if sys.platform == "darwin":
        return _proc_instance_darwin(pid)
    if sys.platform.startswith("linux"):
        return _proc_instance_linux(pid)
    return None


def peer_credentials(sock):
    """(uid, pid) of a connected `AF_UNIX` socket's peer, or `None`.

    FAILS CLOSED. `None` on any unsupported platform, any missing constant,
    any OSError — the caller must refuse, never assume trusted. Constants
    as the macOS headers declare them: `SOL_LOCAL=0`, `LOCAL_PEERCRED=0x001`
    (uid+groups, NO pid), `LOCAL_PEERPID=0x002` (pid, a SEPARATE call) —
    macOS does not combine them the way Linux's single `SO_PEERCRED` does.
    """
    if sys.platform == "darwin":
        try:
            sol_local, local_peercred, local_peerpid = 0, 0x001, 0x002
            raw = sock.getsockopt(sol_local, local_peercred, 128)
            _version, uid = struct.unpack_from("=II", raw, 0)
            pid_raw = sock.getsockopt(sol_local, local_peerpid,
                                      struct.calcsize("i"))
            (pid,) = struct.unpack("i", pid_raw)
            return uid, pid
        except OSError:
            return None
    if sys.platform.startswith("linux"):
        try:
            so_peercred = getattr(socket, "SO_PEERCRED", 17)
            raw = sock.getsockopt(socket.SOL_SOCKET, so_peercred,
                                  struct.calcsize("3i"))
            pid, uid, _gid = struct.unpack("3i", raw)
            return uid, pid
        except OSError:
            return None
    return None


def verify_peer(sock, root_pid, root_start_key, expected_uid,
               max_depth=MAX_ANCESTRY_DEPTH):
    """Is this connection admitted? `(ok, reason)`, `reason` for logs only —
    NEVER for an event, a panel or anything persisted.

    Two checks, in the order stated in this module's docstring: the UID
    match is the hard boundary; the ancestry-and-start-time chain is defense
    in depth, checked and enforced, but not oversold as complete — see
    above. `root_start_key is None` (root not yet bound — a narrow window
    right after the socket starts listening and before `agy` has actually
    been spawned) refuses outright, the same as any other lookup failure.
    """
    ident = peer_credentials(sock)
    if ident is None:
        return False, "peer credentials unavailable on this platform"
    uid, pid = ident
    if uid != expected_uid:
        return False, "peer uid does not match this server's own user"
    if root_pid is None or root_start_key is None:
        return False, "session root not yet bound"
    root_now = proc_instance(root_pid)
    if root_now is None or root_now.start_key != root_start_key:
        return False, "session root process instance no longer matches"
    cur = pid
    for _ in range(max_depth):
        if cur == root_pid:
            return True, "admitted"
        info = proc_instance(cur)
        if info is None:
            return False, "ancestry lookup failed"
        if info.start_key < root_start_key:
            return False, "a hop predates the session root — not this family"
        if info.ppid in (0, 1):
            return False, "reached an unrelated process without finding the root"
        cur = info.ppid
    return False, "ancestry chain exceeded the depth bound"

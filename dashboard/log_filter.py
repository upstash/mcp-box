"""Filter merged process output before it reaches either rotating log file."""

import json
import os
import re
import signal
import subprocess
import sys
from pathlib import Path
from urllib.parse import quote, quote_plus

LIMIT = 5 * 1024 * 1024
MAX_LINE = 256 * 1024
MASK = "[redacted]"
CSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")
SENSITIVE = re.compile(r"secret|pass|token|auth|key|credential|pin", re.IGNORECASE)
HEADER = re.compile(
    r"""(\b(?:authorization|(?:set-)?cookie)\b["']?\s*[:=]\s*["']?(?:(?:bearer|basic)\s+)?).*""",
    re.IGNORECASE,
)
SCHEME = re.compile(r"""(\b(?:Bearer|Basic)\s+)[^\s"']+""", re.IGNORECASE)
FIELD = re.compile(
    r"""((?<![\w-])[\w-]{0,80}(?:password|passwd|secret|api[_-]?key|token|signature)\b["']?\s*[:=]\s*)"""
    r"""(?:"(?:[^"\\]|\\.)*(?:"|$)|'(?:[^'\\]|\\.)*(?:'|$)|[^\s&,;]+)""",
    re.IGNORECASE,
)
LINK = re.compile(r"(#(?:invite|dashboard|docs)=)[\w-]{43}", re.IGNORECASE)
USERINFO = re.compile(r"(\b[a-z][a-z0-9+.-]{0,30}://)[^\s/@]+@", re.IGNORECASE)


def literals(values):
    result = set()
    for key, value in values.items():
        if not isinstance(value, str):
            raise TypeError("Invalid runtime settings")
        # Don't replace every 1 in port numbers and URLs for DEBUG=1.
        if len(value) < (4 if SENSITIVE.search(key) else 8):
            continue
        result.update(
            (
                value,
                json.dumps(value, ensure_ascii=False)[1:-1],
                json.dumps(value)[1:-1],
                quote(value, safe=""),
                quote_plus(value, safe=""),
            )
        )
        result.update(part for part in value.splitlines() if len(part) >= 4)
    return result


class Redactor:
    def __init__(self, path):
        self.path = path
        self.inherited = literals(
            {k: v for k, v in os.environ.items() if SENSITIVE.search(k)}
        )
        self.version = None
        self.current = set()
        self.values = []
        self.private_key = False
        self.possible_key = False

    def refresh(self):
        try:
            self.load_settings()
        except (OSError, ValueError, TypeError, AttributeError, RecursionError):
            return False
        return True

    def load_settings(self):
        info = self.path.stat()
        version = info.st_ino, info.st_mtime_ns, info.st_size
        if version != self.version:
            current = literals(json.loads(self.path.read_text(encoding="utf-8")))
            # Settings are replaced before the old child shuts down. Its last
            # few lines can still contain the previous values.
            self.values = sorted(
                current | self.current | self.inherited, key=len, reverse=True
            )
            self.current = current
            self.version = version

    def clean(self, raw):
        line = CONTROL.sub("", CSI.sub("", raw.decode("utf-8", "replace")))
        if self.possible_key and line.strip():
            self.possible_key = False
            self.private_key = bool(
                re.search(
                    r"(?:^|\s)[A-Za-z0-9+/]{24,}={0,2}\s*$|Proc-Type:|DEK-Info:", line
                )
            )
        if "-----BEGIN " in line and "PRIVATE KEY-----" in line:
            prefix = line.split("-----BEGIN ", 1)[0].rstrip()
            # A diagnostic can quote a PEM marker. Keep masking real keys
            # including assignments, JSON values and prefixed PEM output.
            if (
                not self.private_key
                and prefix
                and not re.search(r"""[:=]\s*["']?$""", prefix)
            ):
                self.possible_key = "-----END " not in line
                return MASK
            self.private_key = True
        if self.private_key:
            if "-----END " in line and "PRIVATE KEY-----" in line:
                self.private_key = False
            return MASK
        if not self.refresh():
            return "[output hidden while runtime settings are unavailable]"
        for value in self.values:
            line = line.replace(value, MASK)
        line = HEADER.sub(r"\1[redacted]", line)
        line = SCHEME.sub(r"\1[redacted]", line)
        line = FIELD.sub(r"\1[redacted]", line)
        line = LINK.sub(r"\1[redacted]", line)
        return USERINFO.sub(r"\1[redacted]@", line)

    def lines(self, stream):
        # The first output can come from a previously silent child at shutdown.
        self.refresh()
        # Never split a credential across writes, rotation, tail or UTF-8 frames.
        while raw := stream.readline(MAX_LINE + 1):
            if len(raw) > MAX_LINE:
                while raw and not raw.endswith(b"\n"):
                    raw = stream.readline(MAX_LINE + 1)
                yield b"[oversized log line omitted]\n"
                continue
            text = self.clean(raw.rstrip(b"\n"))
            line = text.encode("utf-8") + b"\n"
            yield line if len(line) <= MAX_LINE else b"[oversized log line omitted]\n"


def launch(redactor, command):
    # Keep the gateway PID for readiness checks and signals. Only the forked
    # writer loads the server settings. No values enter the launch command.
    path = Path(__file__).with_name("server.log").resolve()
    reader, writer = os.pipe()
    if os.fork():
        os.close(reader)
        os.dup2(writer, 1)
        os.dup2(writer, 2)
        os.close(writer)
        signal.signal(signal.SIGPIPE, signal.SIG_DFL)
        os.execvp(command[0], command)
    os.close(writer)
    os.close(0)
    log = path.open("ab", buffering=0)
    size = log.tell()
    with os.fdopen(reader, "rb") as output:
        for line in redactor.lines(output):
            if size + len(line) > LIMIT:
                log.close()
                path.replace(str(path) + ".1")
                log = path.open("ab", buffering=0)
                size = 0
            size += log.write(line)
    log.close()


if __name__ == "__main__":
    filter_output = Redactor(Path(__file__).with_name("environment.json"))
    if sys.argv[1] == "--build":
        with subprocess.Popen(
            sys.argv[2:], stdout=subprocess.PIPE, stderr=subprocess.STDOUT
        ) as child:
            for entry in filter_output.lines(child.stdout):
                sys.stdout.buffer.write(entry)
        sys.exit(child.returncode)
    launch(filter_output, sys.argv[1:])

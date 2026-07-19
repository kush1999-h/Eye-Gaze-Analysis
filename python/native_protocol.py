import json
import struct
import sys
import threading
import traceback


_WRITE_LOCK = threading.Lock()


def log(message):
    print(str(message), file=sys.stderr, flush=True)


def read_message(stdin=None):
    """Read one Chrome Native Messaging JSON message from stdin.

    Chrome prefixes every message with a 4-byte little-endian unsigned length.
    The host must never print debug text to stdout, because stdout is reserved
    for these framed JSON messages only.
    """
    stream = stdin or sys.stdin.buffer
    raw_length = stream.read(4)
    if not raw_length:
        return None
    if len(raw_length) != 4:
        raise EOFError("Incomplete native message length header.")

    message_length = struct.unpack("<I", raw_length)[0]
    if message_length <= 0:
        raise ValueError("Invalid native message length.")

    raw_message = stream.read(message_length)
    if len(raw_message) != message_length:
        raise EOFError("Incomplete native message payload.")

    return json.loads(raw_message.decode("utf-8"))


def write_message(message, stdout=None):
    stream = stdout or sys.stdout.buffer
    payload = json.dumps(message, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    header = struct.pack("<I", len(payload))
    with _WRITE_LOCK:
        stream.write(header)
        stream.write(payload)
        stream.flush()


def write_error(message, code="native_host_error", details=None):
    error = {
        "type": "error",
        "code": code,
        "message": str(message)
    }
    if details:
        error["details"] = details
    write_message(error)


def safe_command(handler, command):
    try:
        return handler(command)
    except Exception as exc:
        log(traceback.format_exc())
        write_error(exc)
        return None

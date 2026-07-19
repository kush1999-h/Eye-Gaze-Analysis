import sys
import traceback

from gaze_runtime import GazeRuntime
from native_protocol import log, read_message, write_error, write_message


def main():
    runtime = GazeRuntime(
        on_sample=write_message,
        on_error=lambda error: write_error(error, code="runtime_error")
    )

    log("Eye Gaze UX Analyzer native host started.")

    while True:
        try:
            message = read_message()
            if message is None:
                runtime.shutdown()
                break

            command = message.get("command")
            if command == "start":
                write_message(runtime.start(session_id=message.get("session_id")))
            elif command == "stop":
                write_message(runtime.stop())
            elif command == "status":
                write_message(runtime.status())
            elif command == "runtime_health":
                write_message(runtime.runtime_health())
            elif command == "calibration_info":
                write_message(runtime.calibration_info())
            elif command == "validate_calibration":
                write_message(runtime.validate_calibration())
            elif command == "open_calibration":
                write_message(runtime.open_calibration())
            elif command == "open_tester":
                write_message(runtime.open_tester())
            elif command == "shutdown":
                write_message(runtime.shutdown())
                break
            else:
                write_error(f"Unknown command: {command}", code="unknown_command")
        except Exception as exc:
            log(traceback.format_exc())
            write_error(exc)

    log("Eye Gaze UX Analyzer native host stopped.")
    return 0


if __name__ == "__main__":
    sys.exit(main())

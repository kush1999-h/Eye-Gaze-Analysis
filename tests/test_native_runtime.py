import io
import sys
import unittest
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
PYTHON_DIR = ROOT / "python"
if str(PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(PYTHON_DIR))

import gaze_runtime
from gaze_runtime import GazeRuntime
from native_protocol import read_message, write_message


class NativeProtocolTests(unittest.TestCase):
    def test_native_message_round_trip(self):
        stream = io.BytesIO()
        payload = {"command": "status", "value": 42}

        write_message(payload, stdout=stream)
        stream.seek(0)

        self.assertEqual(read_message(stdin=stream), payload)


class GazeRuntimeTests(unittest.TestCase):
    def test_stop_is_idempotent_without_camera(self):
        runtime = GazeRuntime(on_sample=lambda _message: None)

        first = runtime.stop()
        second = runtime.stop()

        self.assertFalse(first["recording"])
        self.assertFalse(second["recording"])
        self.assertEqual(second["camera_state"], "released")

    def test_calibration_info_reports_missing_model(self):
        runtime = GazeRuntime(on_sample=lambda _message: None)

        with patch.object(gaze_runtime, "MODEL_PATH", ROOT / "missing-model.pkl"):
            info = runtime.calibration_info()

        self.assertEqual(info["type"], "calibration_info")
        self.assertEqual(info["status"], "missing")
        self.assertFalse(info["model_exists"])

    def test_open_calibration_stops_before_launching(self):
        runtime = GazeRuntime(on_sample=lambda _message: None)
        runtime.running = True

        with patch.object(runtime, "_launch_script", return_value={"type": "calibration_started"}) as launch:
            response = runtime.open_calibration()

        self.assertEqual(response["type"], "calibration_started")
        self.assertFalse(runtime.running)
        launch.assert_called_once()


if __name__ == "__main__":
    unittest.main()

import sys
import threading
import time
import pickle
import subprocess
from pathlib import Path
from uuid import uuid4


PYTHON_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = PYTHON_DIR.parent
PROJECT_PARENT = PROJECT_ROOT.parent

if str(PROJECT_PARENT) not in sys.path:
    sys.path.insert(0, str(PROJECT_PARENT))


MODEL_PATH = PROJECT_ROOT / "models" / "local_user" / "model_point.pkl"
CALIBRATION_SCRIPT = PROJECT_ROOT / "run_calibration.py"
TESTER_SCRIPT = PROJECT_ROOT / "test_gaze_point.py"


class GazeRuntime:
    def __init__(self, on_sample, on_error=None):
        self.on_sample = on_sample
        self.on_error = on_error or (lambda error: None)
        self.session_id = None
        self.model_payload = None
        self.model = None
        self.cap = None
        self.face_mesh = None
        self.thread = None
        self.stop_event = threading.Event()
        self.running = False
        self.last_sample = None
        self.last_error = None
        self.last_sample_at = None
        self.camera_state = "off"
        self.child_processes = []
        self.screen_w = None
        self.screen_h = None
        self.smoothed_point = None
        self._deps_loaded = False
        self._np = None
        self._build_point_feature_sample = None
        self._capture_frame = None
        self._extract_landmarks = None
        self._init_camera = None
        self._init_face_mesh = None

    def _ensure_runtime_deps(self):
        if self._deps_loaded:
            return

        # Keep these imports lazy so Native Messaging commands like "status"
        # respond quickly and do not initialize the webcam/MediaPipe stack.
        import numpy as np
        from eye_gaze_analysis.utils import build_point_feature_sample
        from eye_gaze_analysis.utils import capture_frame, extract_landmarks
        from eye_gaze_analysis.utils import init_camera, init_face_mesh

        self._np = np
        self._build_point_feature_sample = build_point_feature_sample
        self._capture_frame = capture_frame
        self._extract_landmarks = extract_landmarks
        self._init_camera = init_camera
        self._init_face_mesh = init_face_mesh
        self._deps_loaded = True

    def load(self):
        if not MODEL_PATH.exists():
            raise FileNotFoundError(f"Missing model file: {MODEL_PATH}")
        with open(MODEL_PATH, "rb") as f:
            self.model_payload = pickle.load(f)
        self.model = self.model_payload["model"] if isinstance(self.model_payload, dict) else self.model_payload
        self.screen_w = int(self.model_payload.get("screen_w", 0) or 0) if isinstance(self.model_payload, dict) else 0
        self.screen_h = int(self.model_payload.get("screen_h", 0) or 0) if isinstance(self.model_payload, dict) else 0

    def start(self, session_id=None):
        if self.running:
            return self.status()
        if self.model is None:
            self.load()

        self._ensure_runtime_deps()
        self.session_id = session_id or str(uuid4())
        self.stop_event.clear()
        self.smoothed_point = None
        try:
            self.camera_state = "opening"
            self.cap = self._init_camera()
            self.face_mesh = self._init_face_mesh()
        except Exception:
            self._release()
            raise
        self.camera_state = "on"
        self.running = True
        self.thread = threading.Thread(target=self._loop, name="gaze-runtime", daemon=True)
        self.thread.start()
        return self.status()

    def stop(self):
        self.stop_event.set()
        self.running = False
        if self.thread and self.thread.is_alive():
            self.thread.join(timeout=2.0)
        self.thread = None
        self._release()
        return self.status()

    def shutdown(self):
        return self.stop()

    def status(self):
        return {
            "type": "status",
            "recording": self.running,
            "session_id": self.session_id,
            "model_loaded": self.model is not None,
            "model_path": str(MODEL_PATH),
            "last_sample": self.last_sample,
            "camera_state": self.camera_state,
            "last_sample_at": self.last_sample_at,
            "error": self.last_error
        }

    def calibration_info(self):
        model_exists = MODEL_PATH.exists()
        if self.model_payload is None and model_exists:
            try:
                self.load()
            except Exception as exc:
                self.last_error = str(exc)
                return {
                    "type": "calibration_info",
                    "status": "error",
                    "calibration_status": "error",
                    "model_exists": True,
                    "model_loaded": False,
                    "model_path": str(MODEL_PATH),
                    "message": str(exc)
                }
        if not model_exists:
            return {
                "type": "calibration_info",
                "status": "missing",
                "calibration_status": "missing",
                "model_exists": False,
                "model_loaded": False,
                "model_path": str(MODEL_PATH),
                "message": "No calibration model has been saved yet."
            }
        if not isinstance(self.model_payload, dict):
            return {
                "type": "calibration_info",
                "status": "unknown",
                "calibration_status": "unknown",
                "model_exists": model_exists,
                "model_loaded": self.model is not None,
                "model_path": str(MODEL_PATH),
                "message": "Model payload does not include calibration metadata."
            }

        metrics = self.model_payload.get("validation_metrics", {})
        median_px = metrics.get("median_px")
        status = "unknown"
        if isinstance(median_px, (int, float)):
            if median_px <= 60:
                status = "good"
            elif median_px <= 110:
                status = "medium"
            else:
                status = "poor"

        return {
            "type": "calibration_info",
            "status": status,
            "calibration_status": status,
            "model_exists": model_exists,
            "model_loaded": self.model is not None,
            "model_path": str(MODEL_PATH),
            "model_name": self.model_payload.get("model_name"),
            "feature_version": self.model_payload.get("feature_version"),
            "screen_w": self.model_payload.get("screen_w"),
            "screen_h": self.model_payload.get("screen_h"),
            "estimated_error_px": median_px,
            "mean_error_px": metrics.get("mean_px"),
            "median_error_px": median_px,
            "p90_error_px": metrics.get("p90_px"),
            "validation_metrics": metrics,
            "created_at": self.model_payload.get("created_at")
        }

    def validate_calibration(self):
        info = self.calibration_info()
        info["type"] = "calibration_validation"
        info["message"] = (
            "V1 validation uses saved holdout metrics from calibration. "
            "Interactive target validation can be added later."
        )
        return info

    def runtime_health(self):
        sample_age_ms = None
        if self.last_sample_at is not None:
            sample_age_ms = int((time.time() * 1000) - self.last_sample_at)
        return {
            "type": "runtime_health",
            "recording": self.running,
            "camera_state": self.camera_state,
            "model_exists": MODEL_PATH.exists(),
            "model_loaded": self.model is not None,
            "session_id": self.session_id,
            "last_sample_age_ms": sample_age_ms,
            "last_sample": self.last_sample,
            "error": self.last_error
        }

    def open_calibration(self):
        self.stop()
        return self._launch_script(CALIBRATION_SCRIPT, "calibration_started")

    def open_tester(self):
        self.stop()
        return self._launch_script(TESTER_SCRIPT, "tester_started")

    def _launch_script(self, script_path, message_type):
        if not script_path.exists():
            raise FileNotFoundError(f"Missing script: {script_path}")
        python_exe = sys.executable or "python"
        creationflags = subprocess.CREATE_NEW_PROCESS_GROUP if sys.platform.startswith("win") else 0
        process = subprocess.Popen(
            [python_exe, str(script_path)],
            cwd=str(PROJECT_ROOT),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=creationflags
        )
        self.child_processes.append(process)
        return {
            "type": message_type,
            "process_id": process.pid,
            "script": str(script_path)
        }

    def _loop(self):
        while not self.stop_event.is_set():
            try:
                self._tick()
            except Exception as exc:
                self.last_error = str(exc)
                self.on_error(exc)
                time.sleep(0.2)
            time.sleep(0.03)
        self._release()

    def _tick(self):
        frame = self._capture_frame(self.cap)
        timestamp = int(time.time() * 1000)
        if frame is None:
            self._emit_missing(timestamp)
            return

        landmarks = self._extract_landmarks(frame, self.face_mesh)
        if not landmarks:
            self._emit_missing(timestamp)
            return

        frame_h, frame_w = frame.shape[:2]
        screen_w = self.screen_w or frame_w
        screen_h = self.screen_h or frame_h
        sample = self._build_point_feature_sample(landmarks, screen_w, screen_h, frame_w=frame_w, frame_h=frame_h)
        if not sample.valid:
            self._emit_missing(timestamp, sample)
            return

        prediction = self.model.predict(self._np.array(sample.features, dtype=self._np.float32).reshape(1, -1))[0]
        x_norm = float(self._np.clip(prediction[0], 0.0, 1.0))
        y_norm = float(self._np.clip(prediction[1], 0.0, 1.0))
        x_px = x_norm * screen_w
        y_px = y_norm * screen_h

        if self.smoothed_point is None:
            self.smoothed_point = (x_px, y_px)
        else:
            old_x, old_y = self.smoothed_point
            self.smoothed_point = ((old_x * 0.72) + (x_px * 0.28), (old_y * 0.72) + (y_px * 0.28))

        smooth_x, smooth_y = self.smoothed_point
        message = {
            "type": "gaze_sample",
            "session_id": self.session_id,
            "timestamp": timestamp,
            "x_px": smooth_x,
            "y_px": smooth_y,
            "x_norm": smooth_x / screen_w if screen_w else x_norm,
            "y_norm": smooth_y / screen_h if screen_h else y_norm,
            "quality": sample.quality,
            "yaw": sample.yaw,
            "pitch": sample.pitch,
            "roll": sample.roll,
            "face_detected": True
        }
        self.last_sample = message
        self.last_sample_at = timestamp
        self.on_sample(message)

    def _emit_missing(self, timestamp, sample=None):
        message = {
            "type": "gaze_sample",
            "session_id": self.session_id,
            "timestamp": timestamp,
            "x_px": None,
            "y_px": None,
            "x_norm": None,
            "y_norm": None,
            "quality": getattr(sample, "quality", 0.0) if sample else 0.0,
            "yaw": getattr(sample, "yaw", None) if sample else None,
            "pitch": getattr(sample, "pitch", None) if sample else None,
            "roll": getattr(sample, "roll", None) if sample else None,
            "face_detected": False
        }
        self.last_sample = message
        self.last_sample_at = timestamp
        self.on_sample(message)

    def _release(self):
        try:
            if self.cap is not None:
                self.cap.release()
        finally:
            try:
                if self.face_mesh is not None and hasattr(self.face_mesh, "close"):
                    self.face_mesh.close()
            except Exception:
                pass
            self.cap = None
            self.face_mesh = None
            self.camera_state = "released"

import csv
import sys
import time
import tkinter as tk
from collections import deque
from pathlib import Path
from tkinter import messagebox

import numpy as np


PACKAGE_DIR = Path(__file__).resolve().parent
PROJECT_PARENT = PACKAGE_DIR.parent

if str(PROJECT_PARENT) not in sys.path:
    sys.path.insert(0, str(PROJECT_PARENT))

from eye_gaze_analysis.utils import build_point_feature_sample  # noqa: E402
from eye_gaze_analysis.utils import capture_frame, extract_landmarks  # noqa: E402
from eye_gaze_analysis.utils import init_camera, init_face_mesh, load_model  # noqa: E402


MODEL_PATH = PACKAGE_DIR / "models" / "local_user" / "model_point.pkl"
LOG_DIR = PACKAGE_DIR / "data" / "local_user"


class GazePointTestWindow:
    def __init__(self, root):
        self.root = root
        self.root.title("Continuous Eye Gaze Test")
        self.root.configure(bg="black")
        self.root.attributes("-fullscreen", True)
        self.root.bind("<Escape>", lambda _event: self.close())
        self.root.protocol("WM_DELETE_WINDOW", self.close)

        self.screen_w = self.root.winfo_screenwidth()
        self.screen_h = self.root.winfo_screenheight()

        self.canvas = tk.Canvas(self.root, bg="black", highlightthickness=0)
        self.canvas.pack(fill=tk.BOTH, expand=True)

        self.status_id = self.canvas.create_text(
            24,
            24,
            text="Starting camera...",
            fill="white",
            anchor="nw",
            font=("Helvetica", 16, "bold"),
        )

        self.trail = deque(maxlen=220)
        self.point = None
        self.last_seen_at = 0.0
        self.cap = None
        self.face_mesh = None
        self.model = None
        self.payload = None
        self.log_file = None
        self.log_writer = None
        self.running = False

        self._draw_reference_grid()
        self._start()

    def _draw_reference_grid(self):
        for ratio in (0.25, 0.5, 0.75):
            x = int(self.screen_w * ratio)
            y = int(self.screen_h * ratio)
            self.canvas.create_line(x, 0, x, self.screen_h, fill="#252525", width=1)
            self.canvas.create_line(0, y, self.screen_w, y, fill="#252525", width=1)

    def _start(self):
        if not MODEL_PATH.exists():
            messagebox.showerror(
                "Model Missing",
                f"Could not find continuous gaze model:\n{MODEL_PATH}\n\n"
                "Run python run_calibration.py first.",
            )
            self.root.after(100, self.close)
            return

        try:
            self.payload = load_model(str(MODEL_PATH))
            self.model = self.payload["model"] if isinstance(self.payload, dict) else self.payload
            self.cap = init_camera()
            self.face_mesh = init_face_mesh()
            self._open_log()
        except Exception as exc:
            messagebox.showerror("Startup Error", str(exc))
            self.root.after(100, self.close)
            return

        self.running = True
        model_name = self.payload.get("model_name", "model") if isinstance(self.payload, dict) else "model"
        self._set_status(f"Loaded {model_name}. Move your eyes. Press Esc to close.")
        self._tick()

    def _open_log(self):
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        path = LOG_DIR / f"gaze_session_{time.strftime('%Y%m%d_%H%M%S')}.csv"
        self.log_file = open(path, "w", newline="", encoding="utf-8")
        self.log_writer = csv.writer(self.log_file)
        self.log_writer.writerow(
            [
                "timestamp",
                "x_norm",
                "y_norm",
                "x_px",
                "y_px",
                "yaw",
                "pitch",
                "roll",
                "quality",
                "face_detected",
            ]
        )

    def _tick(self):
        if not self.running:
            return

        frame = capture_frame(self.cap)
        if frame is None:
            self._handle_missing_face("No camera frame")
            self.root.after(30, self._tick)
            return

        landmarks = extract_landmarks(frame, self.face_mesh)
        if not landmarks:
            self._handle_missing_face("No face detected")
            self.root.after(30, self._tick)
            return

        frame_h, frame_w = frame.shape[:2]
        sample = build_point_feature_sample(
            landmarks,
            self.screen_w,
            self.screen_h,
            frame_w=frame_w,
            frame_h=frame_h,
        )
        if not sample.valid:
            self._handle_missing_face(sample.reason or "Invalid face geometry", sample=sample)
            self.root.after(30, self._tick)
            return

        prediction = self.model.predict(np.array(sample.features, dtype=np.float32).reshape(1, -1))[0]
        x_norm = float(np.clip(prediction[0], 0.0, 1.0))
        y_norm = float(np.clip(prediction[1], 0.0, 1.0))
        x_px = x_norm * self.screen_w
        y_px = y_norm * self.screen_h

        in_range = self._is_in_pose_range(sample)
        color = "#00ff88" if in_range and sample.quality >= 0.55 else "#ffd84d"
        warning = "" if color == "#00ff88" else " | head outside calibrated range"
        self._draw_gaze(x_px, y_px, color)
        self._set_status(
            f"x={x_norm:.3f} y={y_norm:.3f} | "
            f"yaw={sample.yaw:.1f} pitch={sample.pitch:.1f} roll={sample.roll:.1f}"
            f"{warning}"
        )
        self._log(time.time(), x_norm, y_norm, x_px, y_px, sample, 1)
        self.last_seen_at = time.time()
        self.root.after(30, self._tick)

    def _handle_missing_face(self, text, sample=None):
        if time.time() - self.last_seen_at > 0.6:
            self._set_status(text)
        if sample is None:
            self._log(time.time(), "", "", "", "", None, 0)
        else:
            self._log(time.time(), "", "", "", "", sample, 0)

    def _is_in_pose_range(self, sample):
        if not isinstance(self.payload, dict):
            return True
        ranges = self.payload.get("pose_ranges", {})
        for key in ["yaw", "pitch", "roll", "face_center_x", "face_center_y", "face_width", "face_height"]:
            value = getattr(sample, key)
            bounds = ranges.get(key)
            if bounds and not (bounds["min"] <= value <= bounds["max"]):
                return False
        return True

    def _draw_gaze(self, x, y, color):
        if self.point is None:
            self.point = (x, y)
        else:
            old_x, old_y = self.point
            self.point = (old_x * 0.72 + x * 0.28, old_y * 0.72 + y * 0.28)

        px, py = self.point
        self.trail.append((px, py))

        self.canvas.delete("trail")
        points = list(self.trail)
        for index in range(1, len(points)):
            x1, y1 = points[index - 1]
            x2, y2 = points[index]
            shade = int(80 + 140 * (index / max(1, len(points) - 1)))
            line_color = f"#00{shade:02x}88" if color == "#00ff88" else "#b39433"
            self.canvas.create_line(x1, y1, x2, y2, fill=line_color, width=3, tags="trail")

        radius = 14
        self.canvas.delete("point")
        self.canvas.create_oval(
            px - radius,
            py - radius,
            px + radius,
            py + radius,
            fill=color,
            outline="white",
            width=2,
            tags="point",
        )
        self.canvas.create_oval(px - 3, py - 3, px + 3, py + 3, fill="white", outline="", tags="point")

    def _log(self, timestamp, x_norm, y_norm, x_px, y_px, sample, face_detected):
        if not self.log_writer:
            return
        if sample is None:
            row = [timestamp, x_norm, y_norm, x_px, y_px, "", "", "", "", face_detected]
        else:
            row = [
                timestamp,
                x_norm,
                y_norm,
                x_px,
                y_px,
                sample.yaw,
                sample.pitch,
                sample.roll,
                sample.quality,
                face_detected,
            ]
        self.log_writer.writerow(row)

    def _set_status(self, text):
        self.canvas.itemconfigure(self.status_id, text=text)
        self.canvas.tag_raise(self.status_id)

    def close(self):
        self.running = False
        if self.cap is not None:
            self.cap.release()
            self.cap = None
        if self.face_mesh is not None:
            try:
                self.face_mesh.close()
            except Exception:
                pass
            self.face_mesh = None
        if self.log_file is not None:
            self.log_file.close()
            self.log_file = None
        self.root.destroy()


def main():
    root = tk.Tk()
    GazePointTestWindow(root)
    root.mainloop()


if __name__ == "__main__":
    main()

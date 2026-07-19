import csv
import os
import pickle
import time
import tkinter as tk
from dataclasses import dataclass
from tkinter import messagebox

import numpy as np
from sklearn.ensemble import ExtraTreesRegressor, HistGradientBoostingRegressor, RandomForestRegressor
from sklearn.metrics import mean_absolute_error
from sklearn.model_selection import train_test_split
from sklearn.multioutput import MultiOutputRegressor

from .utils import FEATURE_VERSION, build_point_feature_sample
from .utils import capture_frame, extract_landmarks, init_camera, init_face_mesh


BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_ROOT = os.path.join(BASE_DIR, "data")
MODEL_ROOT = os.path.join(BASE_DIR, "models")


@dataclass
class PointTarget:
    index: int
    x_norm: float
    y_norm: float


HEAD_STATES = [
    ("center", "Head: center"),
    ("slight_left", "Head: slight left"),
    ("slight_right", "Head: slight right"),
    ("slight_up", "Head: slight up"),
    ("slight_down", "Head: slight down"),
]


class PointCalibrationSession:
    def __init__(self, parent, patient_id="local_user"):
        self.parent = parent
        self.patient_id = str(patient_id)
        self.screen_w = parent.winfo_screenwidth()
        self.screen_h = parent.winfo_screenheight()

        self.cols = 9
        self.rows = 7
        self.padding = 0.03
        self.samples_per_target = 12
        self.stabilize_delay_ms = 380
        self.sample_interval_ms = 30

        self.targets = self._build_targets()
        self.head_state_index = 0
        self.target_index = 0
        self.target_samples = 0
        self.sample_rows = []
        self.feature_names = None
        self.after_ids = []
        self.running = False
        self.paused = True
        self.cap = None
        self.face_mesh = None
        self.target_items = []

        self.window = tk.Toplevel(parent)
        self.window.attributes("-fullscreen", True)
        self.window.configure(bg="black")
        self.window.title("Continuous Head-Tolerant Gaze Calibration")
        self.window.protocol("WM_DELETE_WINDOW", self.stop)
        self.window.bind("<Escape>", lambda _event: self.stop())
        self.window.bind("<s>", lambda _event: self.resume_collection())
        self.window.bind("<S>", lambda _event: self.resume_collection())
        self.window.bind("<p>", lambda _event: self.pause_collection())
        self.window.bind("<P>", lambda _event: self.pause_collection())

        self.canvas = tk.Canvas(self.window, bg="black", highlightthickness=0)
        self.canvas.pack(fill=tk.BOTH, expand=True)

        self.title_id = self.canvas.create_text(
            self.screen_w // 2,
            48,
            text="Continuous Gaze Calibration",
            fill="white",
            anchor="n",
            font=("Helvetica", 22, "bold"),
        )
        self.status_id = self.canvas.create_text(
            24,
            24,
            text="Starting camera...",
            fill="white",
            anchor="nw",
            font=("Helvetica", 15, "bold"),
        )
        self.instruction_id = self.canvas.create_text(
            self.screen_w // 2,
            90,
            text="Paused. Press S to start or resume. Press P to pause. Press Esc to stop.",
            fill="#d1d5db",
            anchor="n",
            font=("Helvetica", 17),
        )
        self.progress_id = self.canvas.create_text(
            self.screen_w // 2,
            self.screen_h - 36,
            text="",
            fill="white",
            anchor="s",
            font=("Helvetica", 16),
        )
        self._draw_reference_grid()

    def _build_targets(self):
        targets = []
        idx = 0
        for row in range(self.rows):
            y = self.padding + (row / (self.rows - 1)) * (1 - 2 * self.padding)
            row_targets = []
            for col in range(self.cols):
                x = self.padding + (col / (self.cols - 1)) * (1 - 2 * self.padding)
                row_targets.append(PointTarget(idx, x, y))
                idx += 1
            if row % 2:
                row_targets.reverse()
            targets.extend(row_targets)
        return targets

    def _draw_reference_grid(self):
        for target in self.targets:
            x = int(target.x_norm * self.screen_w)
            y = int(target.y_norm * self.screen_h)
            self.canvas.create_oval(x - 3, y - 3, x + 3, y + 3, fill="#2f2f2f", outline="")

    def start(self):
        try:
            self.cap = init_camera()
            self.face_mesh = init_face_mesh()
        except Exception as exc:
            messagebox.showerror("Startup Error", str(exc))
            self.stop()
            return

        self.running = True
        self.paused = True
        self.head_state_index = 0
        self.target_index = 0
        self.target_samples = 0
        self.sample_rows = []
        self._show_current_target()

    def stop(self):
        self.running = False
        for after_id in self.after_ids:
            try:
                self.window.after_cancel(after_id)
            except Exception:
                pass
        self.after_ids = []
        try:
            if self.cap and self.cap.isOpened():
                self.cap.release()
        except Exception:
            pass
        try:
            if self.face_mesh is not None and hasattr(self.face_mesh, "close"):
                self.face_mesh.close()
        except Exception:
            pass
        self.cap = None
        self.face_mesh = None
        if self.window.winfo_exists():
            self.window.destroy()

    def resume_collection(self):
        if not self.running:
            return
        if not self.paused:
            return
        self.paused = False
        self.canvas.itemconfigure(
            self.instruction_id,
            text="Collecting. Follow the red target with your eyes. Press P to pause.",
        )
        self._update_status("Collecting", head_key=HEAD_STATES[self.head_state_index][0])
        after_id = self.window.after(self.stabilize_delay_ms, self._capture_sample)
        self.after_ids.append(after_id)

    def pause_collection(self):
        if not self.running:
            return
        self.paused = True
        for after_id in self.after_ids:
            try:
                self.window.after_cancel(after_id)
            except Exception:
                pass
        self.after_ids = []
        self.canvas.itemconfigure(
            self.instruction_id,
            text="Paused. Press S to start or resume. Press P to pause. Press Esc to stop.",
        )
        self._update_status("Paused", head_key=HEAD_STATES[self.head_state_index][0])

    def _show_current_target(self):
        if not self.running:
            return
        if self.head_state_index >= len(HEAD_STATES):
            self._finish()
            return

        self.target_samples = 0
        head_key, head_label = HEAD_STATES[self.head_state_index]
        target = self.targets[self.target_index]
        self._draw_target(target)
        self._update_status(
            f"{head_label} | Target {self.target_index + 1}/{len(self.targets)}",
            head_key=head_key,
        )
        if self.paused:
            return
        after_id = self.window.after(self.stabilize_delay_ms, self._capture_sample)
        self.after_ids.append(after_id)

    def _draw_target(self, target):
        for item in self.target_items:
            self.canvas.delete(item)
        self.target_items = []

        x = int(target.x_norm * self.screen_w)
        y = int(target.y_norm * self.screen_h)
        radius = 18
        self.target_items.append(
            self.canvas.create_oval(
                x - radius,
                y - radius,
                x + radius,
                y + radius,
                fill="red",
                outline="white",
                width=2,
            )
        )
        self.target_items.append(self.canvas.create_line(x - 28, y, x + 28, y, fill="white", width=2))
        self.target_items.append(self.canvas.create_line(x, y - 28, x, y + 28, fill="white", width=2))

    def _capture_sample(self):
        if not self.running:
            return
        if self.paused:
            self._update_status("Paused", head_key=HEAD_STATES[self.head_state_index][0])
            return

        head_key, head_label = HEAD_STATES[self.head_state_index]
        target = self.targets[self.target_index]
        frame = capture_frame(self.cap)
        if frame is None:
            self._update_status("No camera frame", head_key=head_key)
            self._schedule_next_sample()
            return

        landmarks = extract_landmarks(frame, self.face_mesh)
        if not landmarks:
            self._update_status("No face detected", head_key=head_key)
            self._schedule_next_sample()
            return

        frame_h, frame_w = frame.shape[:2]
        sample = build_point_feature_sample(
            landmarks,
            self.screen_w,
            self.screen_h,
            frame_w=frame_w,
            frame_h=frame_h,
        )
        if sample.valid:
            if self.feature_names is None:
                self.feature_names = sample.feature_names
            self.sample_rows.append(
                {
                    "head_state": head_key,
                    "target_x_norm": target.x_norm,
                    "target_y_norm": target.y_norm,
                    "screen_w": self.screen_w,
                    "screen_h": self.screen_h,
                    "yaw": sample.yaw,
                    "pitch": sample.pitch,
                    "roll": sample.roll,
                    "face_center_x": sample.face_center_x,
                    "face_center_y": sample.face_center_y,
                    "face_width": sample.face_width,
                    "face_height": sample.face_height,
                    "quality": sample.quality,
                    "features": sample.features,
                }
            )
            self.target_samples += 1
            detail = f"{head_label} | Target {self.target_index + 1}/{len(self.targets)}"
        else:
            detail = f"{sample.reason} | {head_label}"

        self._update_status(detail, head_key=head_key)

        if self.target_samples >= self.samples_per_target:
            self._advance_target()
            return

        self._schedule_next_sample()

    def _advance_target(self):
        self.target_index += 1
        if self.target_index >= len(self.targets):
            self.target_index = 0
            self.head_state_index += 1
        after_id = self.window.after(140, self._show_current_target)
        self.after_ids.append(after_id)

    def _schedule_next_sample(self):
        after_id = self.window.after(self.sample_interval_ms, self._capture_sample)
        self.after_ids.append(after_id)

    def _update_status(self, text, head_key=None):
        total_required = len(HEAD_STATES) * len(self.targets) * self.samples_per_target
        collected = len(self.sample_rows)
        head_text = ""
        if head_key:
            head_text = f" | Phase {self.head_state_index + 1}/{len(HEAD_STATES)}"
        self.canvas.itemconfigure(self.status_id, text=f"{text}{head_text}")
        self.canvas.itemconfigure(
            self.progress_id,
            text=(
                f"{collected}/{total_required} valid samples | "
                f"Current target {self.target_samples}/{self.samples_per_target}"
            ),
        )
        self.canvas.tag_raise(self.status_id)
        self.canvas.tag_raise(self.progress_id)

    def _finish(self):
        self.running = False
        self._update_status("Training continuous gaze model...")
        self.window.update_idletasks()

        try:
            data_path, model_path, metrics = self._save_and_train()
        except Exception as exc:
            messagebox.showerror("Training Error", str(exc))
            self.stop()
            return

        messagebox.showinfo(
            "Calibration Complete",
            f"Saved dataset:\n{data_path}\n\n"
            f"Saved model:\n{model_path}\n\n"
            f"Best model: {metrics['best_model']}\n"
            f"Mean error: {metrics['mean_px']:.1f}px\n"
            f"Median error: {metrics['median_px']:.1f}px\n"
            f"90th percentile: {metrics['p90_px']:.1f}px",
        )
        self.stop()

    def _save_and_train(self):
        total_required = len(HEAD_STATES) * len(self.targets) * self.samples_per_target
        if len(self.sample_rows) < total_required:
            raise RuntimeError("Not enough calibration samples were collected.")
        if not self.feature_names:
            raise RuntimeError("No valid feature vectors were collected.")

        data_dir = os.path.join(DATA_ROOT, self.patient_id)
        model_dir = os.path.join(MODEL_ROOT, self.patient_id)
        os.makedirs(data_dir, exist_ok=True)
        os.makedirs(model_dir, exist_ok=True)

        data_path = os.path.join(data_dir, "gaze_point.csv")
        model_path = os.path.join(model_dir, "model_point.pkl")
        self._write_dataset(data_path)

        x = np.array([row["features"] for row in self.sample_rows], dtype=np.float32)
        y = np.array([[row["target_x_norm"], row["target_y_norm"]] for row in self.sample_rows], dtype=np.float32)
        x_train, x_test, y_train, y_test = train_test_split(x, y, test_size=0.2, random_state=42)

        candidates = {
            "random_forest": RandomForestRegressor(n_estimators=300, random_state=42, n_jobs=-1),
            "extra_trees": ExtraTreesRegressor(n_estimators=300, random_state=42, n_jobs=-1),
            "hist_gradient_boosting": MultiOutputRegressor(
                HistGradientBoostingRegressor(max_iter=220, random_state=42)
            ),
        }

        best_name = None
        best_model = None
        best_metrics = None
        all_metrics = {}
        for name, model in candidates.items():
            model.fit(x_train, y_train)
            y_pred = np.clip(model.predict(x_test), 0.0, 1.0)
            metrics = self._pixel_metrics(y_test, y_pred)
            all_metrics[name] = metrics
            if best_metrics is None or metrics["median_px"] < best_metrics["median_px"]:
                best_name = name
                best_model = model
                best_metrics = metrics

        pose_ranges = self._pose_ranges()
        payload = {
            "model": best_model,
            "model_name": best_name,
            "feature_version": FEATURE_VERSION,
            "feature_names": self.feature_names,
            "screen_w": self.screen_w,
            "screen_h": self.screen_h,
            "pose_ranges": pose_ranges,
            "validation_metrics": {
                "best_model": best_name,
                **best_metrics,
                "all_models": all_metrics,
            },
            "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
            "head_states": [key for key, _label in HEAD_STATES],
        }
        with open(model_path, "wb") as f:
            pickle.dump(payload, f)

        return data_path, model_path, payload["validation_metrics"]

    def _write_dataset(self, data_path):
        header = [
            "head_state",
            "target_x_norm",
            "target_y_norm",
            "screen_w",
            "screen_h",
            "yaw",
            "pitch",
            "roll",
            "face_center_x",
            "face_center_y",
            "face_width",
            "face_height",
            "quality",
        ] + self.feature_names
        with open(data_path, "w", newline="", encoding="utf-8") as f:
            writer = csv.writer(f)
            writer.writerow(header)
            for row in self.sample_rows:
                writer.writerow(
                    [
                        row["head_state"],
                        row["target_x_norm"],
                        row["target_y_norm"],
                        row["screen_w"],
                        row["screen_h"],
                        row["yaw"],
                        row["pitch"],
                        row["roll"],
                        row["face_center_x"],
                        row["face_center_y"],
                        row["face_width"],
                        row["face_height"],
                        row["quality"],
                    ]
                    + row["features"]
                )

    def _pixel_metrics(self, y_true, y_pred):
        dx = (y_pred[:, 0] - y_true[:, 0]) * self.screen_w
        dy = (y_pred[:, 1] - y_true[:, 1]) * self.screen_h
        distances = np.sqrt((dx * dx) + (dy * dy))
        return {
            "mean_px": float(np.mean(distances)),
            "median_px": float(np.median(distances)),
            "p90_px": float(np.percentile(distances, 90)),
            "mae_norm": float(mean_absolute_error(y_true, y_pred)),
        }

    def _pose_ranges(self):
        ranges = {}
        for key in [
            "yaw",
            "pitch",
            "roll",
            "face_center_x",
            "face_center_y",
            "face_width",
            "face_height",
        ]:
            values = np.array([row[key] for row in self.sample_rows], dtype=np.float32)
            margin = max(float(np.std(values)) * 1.5, 0.02 if "face_" in key else 2.0)
            ranges[key] = {
                "min": float(np.min(values) - margin),
                "max": float(np.max(values) + margin),
                "mean": float(np.mean(values)),
            }
        return ranges


def open_point_calibration_window(parent, patient_id="local_user"):
    session = PointCalibrationSession(parent, patient_id=patient_id)
    session.start()
    return session

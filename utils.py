import os
import pickle
from dataclasses import dataclass

import cv2
import mediapipe as mp
import numpy as np


BASE_DIR = os.path.dirname(os.path.abspath(__file__))
POINT_MODEL_PATH = os.path.join(BASE_DIR, "models", "local_user", "model_point.pkl")
FEATURE_VERSION = "point_v2_head_pose"


@dataclass
class FeatureSample:
    features: list
    feature_names: list
    yaw: float
    pitch: float
    roll: float
    face_center_x: float
    face_center_y: float
    face_width: float
    face_height: float
    inter_eye_distance: float
    nose_offset_x: float
    nose_offset_y: float
    quality: float
    valid: bool
    reason: str = ""


def load_model(path=POINT_MODEL_PATH):
    with open(path, "rb") as f:
        return pickle.load(f)


def get_camera_index():
    value = os.getenv("EYE_GAZE_CAMERA_INDEX", "1")
    try:
        return int(value)
    except ValueError:
        raise RuntimeError(f"Invalid EYE_GAZE_CAMERA_INDEX value: {value!r}")


def init_camera(index=None):
    camera_index = get_camera_index() if index is None else index

    if os.name == "nt":
        backend = cv2.CAP_DSHOW
        backend_name = "DirectShow"
        cap = cv2.VideoCapture(camera_index, backend)
    else:
        backend_name = "default"
        cap = cv2.VideoCapture(camera_index)

    if not cap.isOpened():
        cap.release()
        raise RuntimeError(
            f"Cannot open webcam index {camera_index} with {backend_name}. "
            "Close other camera apps or set EYE_GAZE_CAMERA_INDEX to another index."
        )

    cap.set(cv2.CAP_PROP_FRAME_WIDTH, 640)
    cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 480)
    cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)

    success, frame = cap.read()
    if not success or frame is None:
        cap.release()
        raise RuntimeError(
            f"Webcam index {camera_index} opened with {backend_name}, but no frame was received."
        )

    return cap


def init_face_mesh():
    if not hasattr(mp, "solutions"):
        raise RuntimeError("mediapipe is missing 'solutions' (check your mediapipe install).")
    return mp.solutions.face_mesh.FaceMesh(
        refine_landmarks=True,
        max_num_faces=1,
        min_detection_confidence=0.6,
        min_tracking_confidence=0.6,
    )


def capture_frame(cap):
    success, frame = cap.read()
    if not success:
        return None
    return cv2.flip(frame, 1)


def extract_landmarks(frame, face_mesh):
    rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
    results = face_mesh.process(rgb)
    if not results.multi_face_landmarks:
        return None
    return results.multi_face_landmarks[0].landmark


def calc_landmark_list(landmarks):
    return [[lm.x, lm.y] for lm in landmarks]


def pre_process_landmarks(points):
    base_x, base_y = points[0]
    rel = [[x - base_x, y - base_y] for x, y in points]
    flat = [value for point in rel for value in point]
    max_val = max(abs(v) for v in flat) or 1.0
    return [v / max_val for v in flat]


def _point_xy(landmark):
    return np.array([landmark.x, landmark.y], dtype=np.float32)


def _feature_name_pairs(prefix, count):
    names = []
    for index in range(count):
        axis = "x" if index % 2 == 0 else "y"
        names.append(f"{prefix}_{index // 2}_{axis}")
    return names


def _eye_ratio_features(lm, left_corner, right_corner, top, bottom, iris):
    corner_left = _point_xy(lm[left_corner])
    corner_right = _point_xy(lm[right_corner])
    eye_top = _point_xy(lm[top])
    eye_bottom = _point_xy(lm[bottom])
    iris_center = _point_xy(lm[iris])

    eye_axis = corner_right - corner_left
    eye_width = float(np.linalg.norm(eye_axis)) or 1.0
    eye_height = float(np.linalg.norm(eye_top - eye_bottom))

    axis_unit = eye_axis / eye_width
    iris_offset = iris_center - corner_left
    iris_x = float(np.dot(iris_offset, axis_unit) / eye_width)
    iris_y = float((iris_center[1] - ((eye_top[1] + eye_bottom[1]) / 2)) / eye_width)
    ear = float(eye_height / eye_width)

    return [iris_x, iris_y, ear]


def _estimate_head_pose(lm, frame_w, frame_h):
    image_points = np.array(
        [
            [lm[1].x * frame_w, lm[1].y * frame_h],
            [lm[152].x * frame_w, lm[152].y * frame_h],
            [lm[33].x * frame_w, lm[33].y * frame_h],
            [lm[263].x * frame_w, lm[263].y * frame_h],
            [lm[61].x * frame_w, lm[61].y * frame_h],
            [lm[291].x * frame_w, lm[291].y * frame_h],
        ],
        dtype=np.float64,
    )
    model_points = np.array(
        [
            [0.0, 0.0, 0.0],
            [0.0, -63.6, -12.5],
            [-43.3, 32.7, -26.0],
            [43.3, 32.7, -26.0],
            [-28.9, -28.9, -24.1],
            [28.9, -28.9, -24.1],
        ],
        dtype=np.float64,
    )

    focal_length = float(frame_w)
    camera_matrix = np.array(
        [
            [focal_length, 0.0, frame_w / 2.0],
            [0.0, focal_length, frame_h / 2.0],
            [0.0, 0.0, 1.0],
        ],
        dtype=np.float64,
    )
    distortion = np.zeros((4, 1), dtype=np.float64)

    success, rotation_vec, _translation_vec = cv2.solvePnP(
        model_points,
        image_points,
        camera_matrix,
        distortion,
        flags=cv2.SOLVEPNP_ITERATIVE,
    )
    if not success:
        return 0.0, 0.0, 0.0

    rotation_matrix, _ = cv2.Rodrigues(rotation_vec)
    angles, *_ = cv2.RQDecomp3x3(rotation_matrix)
    pitch, yaw, roll = [float(angle) for angle in angles]
    return yaw, pitch, roll


def build_point_feature_sample(lm, screen_w, screen_h, frame_w=None, frame_h=None):
    try:
        pose_w = frame_w or screen_w
        pose_h = frame_h or screen_h
        if len(lm) <= 473:
            return FeatureSample([], [], 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, False, "iris landmarks missing")

        eye_indices = [
            33, 133, 159, 145, 160, 144, 158, 153, 468,
            362, 263, 386, 374, 387, 373, 385, 380, 473,
        ]
        face_indices = [1, 10, 33, 61, 152, 199, 234, 263, 291, 454]
        eye_points = calc_landmark_list([lm[index] for index in eye_indices])
        face_points = calc_landmark_list([lm[index] for index in face_indices])

        eye_features = pre_process_landmarks(eye_points)
        face_features = pre_process_landmarks(face_points)
        feature_names = _feature_name_pairs("eye", len(eye_features))
        feature_names += _feature_name_pairs("face", len(face_features))

        left_ratios = _eye_ratio_features(lm, 33, 133, 159, 145, 468)
        right_ratios = _eye_ratio_features(lm, 362, 263, 386, 374, 473)
        ratio_names = [
            "left_iris_x",
            "left_iris_y",
            "left_ear",
            "right_iris_x",
            "right_iris_y",
            "right_ear",
        ]

        xs = [point.x for point in lm[:468]]
        ys = [point.y for point in lm[:468]]
        min_x, max_x = min(xs), max(xs)
        min_y, max_y = min(ys), max(ys)
        face_center_x = (min_x + max_x) / 2
        face_center_y = (min_y + max_y) / 2
        face_width = max_x - min_x
        face_height = max_y - min_y

        left_eye = _point_xy(lm[33])
        right_eye = _point_xy(lm[263])
        nose = _point_xy(lm[1])
        eye_center = (left_eye + right_eye) / 2
        inter_eye_distance = float(np.linalg.norm(right_eye - left_eye)) or 1.0
        nose_offset_x = float((nose[0] - eye_center[0]) / inter_eye_distance)
        nose_offset_y = float((nose[1] - eye_center[1]) / inter_eye_distance)
        iris_span = float(np.linalg.norm(_point_xy(lm[473]) - _point_xy(lm[468])))

        yaw, pitch, roll = _estimate_head_pose(lm, pose_w, pose_h)
        pose_features = [
            yaw / 45.0,
            pitch / 45.0,
            roll / 45.0,
            face_center_x,
            face_center_y,
            face_width,
            face_height,
            inter_eye_distance,
            nose_offset_x,
            nose_offset_y,
            iris_span / inter_eye_distance,
            float(screen_w / screen_h) if screen_h else 1.0,
        ]
        pose_names = [
            "yaw_norm",
            "pitch_norm",
            "roll_norm",
            "face_center_x",
            "face_center_y",
            "face_width",
            "face_height",
            "inter_eye_distance",
            "nose_offset_x",
            "nose_offset_y",
            "iris_span_ratio",
            "screen_ratio",
        ]

        features = eye_features + face_features + left_ratios + right_ratios + pose_features
        names = feature_names + ratio_names + pose_names

        valid = True
        reason = ""
        if abs(roll) > 25:
            valid = False
            reason = "head roll too high"
        elif face_width < 0.08 or face_height < 0.12:
            valid = False
            reason = "face too far"
        elif face_width > 0.85 or face_height > 0.95:
            valid = False
            reason = "face too close"

        roll_penalty = min(abs(roll) / 25.0, 1.0)
        center_penalty = min(abs(face_center_x - 0.5) + abs(face_center_y - 0.5), 1.0)
        quality = max(0.0, 1.0 - (roll_penalty * 0.45) - (center_penalty * 0.35))

        return FeatureSample(
            features=features,
            feature_names=names,
            yaw=yaw,
            pitch=pitch,
            roll=roll,
            face_center_x=face_center_x,
            face_center_y=face_center_y,
            face_width=face_width,
            face_height=face_height,
            inter_eye_distance=inter_eye_distance,
            nose_offset_x=nose_offset_x,
            nose_offset_y=nose_offset_y,
            quality=quality,
            valid=valid,
            reason=reason,
        )
    except Exception as exc:
        return FeatureSample([], [], 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, False, str(exc))


def build_point_feature_vector(lm, screen_w, screen_h, frame_w=None, frame_h=None):
    sample = build_point_feature_sample(lm, screen_w, screen_h, frame_w=frame_w, frame_h=frame_h)
    return sample.features if sample.valid else None


def get_screen_size():
    try:
        import ctypes

        user32 = ctypes.windll.user32
        try:
            user32.SetProcessDPIAware()
        except Exception:
            pass
        return user32.GetSystemMetrics(0), user32.GetSystemMetrics(1)
    except Exception:
        import tkinter as tk

        root = tk.Tk()
        root.withdraw()
        size = root.winfo_screenwidth(), root.winfo_screenheight()
        root.destroy()
        return size

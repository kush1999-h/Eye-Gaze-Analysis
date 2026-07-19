import sys
import tkinter as tk
from pathlib import Path


PACKAGE_DIR = Path(__file__).resolve().parent
PROJECT_PARENT = PACKAGE_DIR.parent

if str(PROJECT_PARENT) not in sys.path:
    sys.path.insert(0, str(PROJECT_PARENT))

from eye_gaze_analysis.point_calibration import open_point_calibration_window  # noqa: E402


def main():
    root = tk.Tk()
    root.withdraw()
    session = open_point_calibration_window(root, patient_id="local_user")
    if not session.window.winfo_exists():
        root.destroy()
        return

    def close_root(event):
        if event.widget == session.window:
            root.after(0, root.destroy)

    session.window.bind("<Destroy>", close_root, add="+")
    root.mainloop()


if __name__ == "__main__":
    main()

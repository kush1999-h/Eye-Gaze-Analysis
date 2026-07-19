@echo off
setlocal
set "HOST_DIR=%~dp0"
set "PROJECT_ROOT=%HOST_DIR%..\.."
set "PYTHON_EXE=%PROJECT_ROOT%\.venv\Scripts\python.exe"

if exist "%PYTHON_EXE%" (
  "%PYTHON_EXE%" "%PROJECT_ROOT%\python\gaze_host.py"
) else (
  python "%PROJECT_ROOT%\python\gaze_host.py"
)

@echo off
setlocal
cd /d "%~dp0"
title DickOnTop Local Server

if not exist "index.html" (
  echo [ERROR] index.html not found.
  echo Extract the whole zip first, then run serve.bat again.
  echo.
  pause
  exit /b 1
)

if not exist "serve.py" (
  echo [ERROR] serve.py not found. Please re-extract the package.
  echo.
  pause
  exit /b 1
)

set "PY="

rem Prefer the py launcher: it skips the Microsoft Store python stub.
where py >nul 2>nul
if not errorlevel 1 (
  py -3 -c "import sys" >nul 2>nul
  if not errorlevel 1 set "PY=py -3"
)

if not defined PY (
  where python >nul 2>nul
  if not errorlevel 1 (
    python -c "import sys" >nul 2>nul
    if not errorlevel 1 set "PY=python"
  )
)

if not defined PY (
  echo [ERROR] No usable Python 3 found.
  echo Install Python 3 from https://www.python.org/downloads/
  echo and tick "Add python.exe to PATH", then run serve.bat again.
  echo.
  pause
  exit /b 1
)

set "PYTHONIOENCODING=utf-8"
set "PYTHONUTF8=1"
chcp 65001 >nul

%PY% serve.py
set "RC=%ERRORLEVEL%"

echo.
echo ---------------------------------------------
echo Server stopped (exit code %RC%).
echo If the page did not open, screenshot the lines above.
echo ---------------------------------------------
pause >nul

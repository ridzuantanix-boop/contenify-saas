@echo off
title Sambung Neon AffiMatik
echo Menyemak sambungan Neon baharu. Sila tunggu...
powershell.exe -NoProfile -File "%~dp0scripts\release\finish-neon-credential-reset.ps1"
if errorlevel 1 (
  echo.
  echo Sambungan belum berjaya. Ambil gambar mesej ralat dan hantar kepada Codex.
) else (
  echo.
  echo SIAP. Balas "siap" kepada Codex.
)
pause

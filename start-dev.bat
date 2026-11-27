@echo off
chcp 65001 >nul
title AI Video Workbench - Dev
echo [1/2] starting server from server/.env ...
start "ai-video-server" cmd /c "cd /d %~dp0server && npm run dev"
echo [2/2] starting web on :5173 ...
timeout /t 3 >nul
start "ai-video-web" cmd /c "cd /d %~dp0web && npm run dev"
echo.
echo Server : port from server/.env (example 8091)
echo Web    : http://localhost:5173

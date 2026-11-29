@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
cd /d "%~dp0"
title Gemini Context Bridge - 上下文分卷切分工具

set "RUN_COUNT=0"

:LOOP
set /a RUN_COUNT+=1
cls

echo ========================================================================
echo   Gemini Context Bridge  ^|  上下文分卷切分工具
echo ========================================================================
echo   目标脚本 : ./split_context.py
echo   工作目录 : %CD%
echo   处理路径 : ./input  --^>  ./output
echo   执行轮次 : 第 !RUN_COUNT! 次   ^|   时间 : %DATE% %TIME:~0,8%
echo ========================================================================
echo.

if not exist "split_context.py" goto :ERR_NO_SCRIPT

set "PY_CMD="
where python >nul 2>nul
if !errorlevel! equ 0 set "PY_CMD=python"
if "!PY_CMD!"=="" (
    where py >nul 2>nul
    if !errorlevel! equ 0 set "PY_CMD=py -3"
)
if "!PY_CMD!"=="" goto :ERR_NO_PYTHON

echo [运行中] !PY_CMD! ./split_context.py
echo ------------------------------------------------------------------------
!PY_CMD! ./split_context.py
set "EXIT_CODE=!errorlevel!"
echo ------------------------------------------------------------------------

if !EXIT_CODE! equ 0 goto :RUN_OK
echo [异常] 脚本执行失败 ^(退出码: !EXIT_CODE!^)
goto :PROMPT

:RUN_OK
echo [完成] 分卷切分成功 ^(退出码: 0^)
goto :PROMPT

:ERR_NO_SCRIPT
echo [错误] 当前目录下未找到 split_context.py，请确认文件位置。
goto :PROMPT

:ERR_NO_PYTHON
echo [错误] 未检测到可用的 Python 环境，请确认已安装 Python 并加入 PATH。
goto :PROMPT

:PROMPT
echo.
echo ========================================================================
echo   [Enter] 清屏并再次执行   ^|   [O] 打开 output 目录   ^|   [Q] 退出
echo ========================================================================
set "USER_CHOICE="
set /p "USER_CHOICE=请选择操作: "

if /i "!USER_CHOICE!"=="Q" goto :END
if /i "!USER_CHOICE!"=="O" goto :OPEN_OUT
goto :LOOP

:OPEN_OUT
if not exist "output" goto :NO_OUT_DIR
start "" "output"
goto :PROMPT

:NO_OUT_DIR
echo [提示] output 目录尚未生成。
goto :PROMPT

:END
echo.
echo 已退出分卷切分工具。
endlocal
exit /b 0
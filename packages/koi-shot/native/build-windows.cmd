@echo off
rem ---------------------------------------------------------------------------
rem koi-shot native build entry (Windows)
rem ---------------------------------------------------------------------------
rem KoiShot's CMake needs the MSVC environment (INCLUDE / LIB); building with
rem Ninja therefore requires a vcvars context. This script sets it up so that
rem `npm run build:native` does not require a Developer Command Prompt.
rem
rem Outputs (in the KoiShot build dir):
rem   koishot_core.dll    capture core, exports the C ABI in koishot_embed.h
rem   koiShotHelper.exe   one-shot capture process, stdout = JSONL
rem
rem Overridable environment variables:
rem   KOISHOT_SOURCE   KoiShot source dir (default: ..\..\..\..\KoiShot)
rem   KOISHOT_BUILD    KoiShot build dir
rem   QT_PREFIX        Qt install prefix
rem   CONFIG           Release / Debug (default: Release)
rem ---------------------------------------------------------------------------
setlocal enabledelayedexpansion

set "NATIVE_DIR=%~dp0"
if "%KOISHOT_SOURCE%"=="" set "KOISHOT_SOURCE=%NATIVE_DIR%..\..\..\..\KoiShot"
if "%KOISHOT_BUILD%"=="" set "KOISHOT_BUILD=%NATIVE_DIR%..\..\..\..\KoiShot\build-embed"
if "%QT_PREFIX%"=="" set "QT_PREFIX=C:/Qt"
if "%CONFIG%"=="" set "CONFIG=Release"
rem thirdpart/ 不入库，QHotkey 缺失时 KoiShot 的 CMake 是硬错误（不是警告）。
rem 嵌入场景下热键由宿主注册，core 里不需要，默认关掉。
if "%KOISHOT_QHOTKEY%"=="" set "KOISHOT_QHOTKEY=OFF"

if not exist "%KOISHOT_SOURCE%\CMakeLists.txt" (
    echo [koi-shot] KoiShot source not found: %KOISHOT_SOURCE%
    echo [koi-shot] set KOISHOT_SOURCE to the KoiShot checkout
    exit /b 1
)

set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not exist "%VSWHERE%" (
    echo [koi-shot] vswhere.exe not found; cannot locate Visual Studio
    exit /b 1
)
for /f "usebackq tokens=*" %%i in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VSPATH=%%i"
if "%VSPATH%"=="" (
    echo [koi-shot] no Visual Studio installation with the MSVC x64 toolset
    exit /b 1
)

call "%VSPATH%\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 (
    echo [koi-shot] vcvars64.bat failed
    exit /b 1
)

rem Prefer the cmake / ninja shipped with Visual Studio so the PATH cannot win.
set "CMAKE_EXE=%VSPATH%\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe"
set "NINJA_EXE=%VSPATH%\Common7\IDE\CommonExtensions\Microsoft\CMake\Ninja\ninja.exe"
if not exist "%CMAKE_EXE%" set "CMAKE_EXE=cmake"
if not exist "%NINJA_EXE%" set "NINJA_EXE=ninja"

set "EMBED_MODULE=%NATIVE_DIR%KoiShotEmbed.cmake"

echo [koi-shot] configure: %KOISHOT_SOURCE% -^> %KOISHOT_BUILD%
"%CMAKE_EXE%" -S "%KOISHOT_SOURCE%" -B "%KOISHOT_BUILD%" -G Ninja -DCMAKE_MAKE_PROGRAM="%NINJA_EXE%" -DCMAKE_BUILD_TYPE=%CONFIG% -DCMAKE_PREFIX_PATH=%QT_PREFIX% -DKOISHOT_QHOTKEY=%KOISHOT_QHOTKEY% -DCMAKE_PROJECT_INCLUDE="%EMBED_MODULE%"
if errorlevel 1 exit /b 1

echo [koi-shot] building koishot_core
"%CMAKE_EXE%" --build "%KOISHOT_BUILD%" --target koishot_core
if errorlevel 1 exit /b 1

echo [koi-shot] done: %KOISHOT_BUILD%\koishot_core.dll
endlocal

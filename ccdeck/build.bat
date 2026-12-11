@echo off
rem Builds the CCDeck installers and copies them to this folder:
rem   CCDeck_<version>_x64-setup.exe      Windows (NSIS)
rem   CCDeck_<version>_android-arm64.apk  Android (signed with the release key)
rem
rem Usage: build.bat            both
rem        build.bat win        Windows only
rem        build.bat android    Android only

setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0"

set "WANT_WIN=1"
set "WANT_ANDROID=1"
if /i "%~1"=="win" set "WANT_ANDROID=0"
if /i "%~1"=="android" set "WANT_WIN=0"

rem ---------------------------------------------------------------- toolchain

if exist "%USERPROFILE%\.cargo\bin\cargo.exe" set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
where cargo >nul 2>nul || (echo [error] cargo not found. Install Rust with rustup. & goto :fail)
where npm >nul 2>nul || (echo [error] npm not found. Install Node.js. & goto :fail)

for /f "usebackq delims=" %%v in (`node -p "require('./src-tauri/tauri.conf.json').version"`) do set "VERSION=%%v"
if not defined VERSION (echo [error] Cannot read the version from src-tauri\tauri.conf.json. & goto :fail)
echo CCDeck %VERSION%

if not exist node_modules (
  echo.
  echo === npm install
  call npm install || goto :fail
)

rem ---------------------------------------------------------------- Windows

if "%WANT_WIN%"=="1" (
  echo.
  echo === Windows installer
  call npx tauri build --bundles nsis || goto :fail
  set "EXE=src-tauri\target\release\bundle\nsis\CCDeck_%VERSION%_x64-setup.exe"
  if not exist "!EXE!" (echo [error] Not found: !EXE! & goto :fail)
  copy /y "!EXE!" "CCDeck_%VERSION%_x64-setup.exe" >nul || goto :fail
  echo Copied CCDeck_%VERSION%_x64-setup.exe
)

rem ---------------------------------------------------------------- Android

if "%WANT_ANDROID%"=="1" (
  echo.
  echo === Android APK
  call :android_env || goto :fail
  if not exist "src-tauri\gen\android\keystore.properties" (
    echo [error] src-tauri\gen\android\keystore.properties is missing: the APK would be unsigned.
    goto :fail
  )
  call npx tauri android build --apk --target aarch64 || goto :fail
  set "APK=src-tauri\gen\android\app\build\outputs\apk\universal\release\app-universal-release.apk"
  if not exist "!APK!" (echo [error] Not found: !APK! & goto :fail)
  copy /y "!APK!" "CCDeck_%VERSION%_android-arm64.apk" >nul || goto :fail
  echo Copied CCDeck_%VERSION%_android-arm64.apk
)

echo.
echo Done.
endlocal
exit /b 0

rem ---------------------------------------------------------------- helpers

rem Sets ANDROID_HOME, NDK_HOME and JAVA_HOME where they are not set already.
:android_env
if not defined ANDROID_HOME set "ANDROID_HOME=%LOCALAPPDATA%\Android\Sdk"
if not exist "%ANDROID_HOME%\platform-tools" (
  echo [error] Android SDK not found at %ANDROID_HOME%. Set ANDROID_HOME.
  exit /b 1
)
if not defined NDK_HOME (
  for /d %%d in ("%ANDROID_HOME%\ndk\*") do set "NDK_HOME=%%~fd"
)
if not defined NDK_HOME (
  echo [error] No NDK under %ANDROID_HOME%\ndk. Set NDK_HOME.
  exit /b 1
)
if not defined JAVA_HOME (
  for /d %%d in ("%ProgramFiles%\Eclipse Adoptium\jdk-21*") do set "JAVA_HOME=%%~fd"
)
if not defined JAVA_HOME (
  echo [error] JDK 21 not found. Set JAVA_HOME.
  exit /b 1
)
echo ANDROID_HOME=%ANDROID_HOME%
echo NDK_HOME=%NDK_HOME%
echo JAVA_HOME=%JAVA_HOME%
exit /b 0

:fail
echo.
echo Build failed.
endlocal
exit /b 1

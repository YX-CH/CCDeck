@echo off
rem Publishes the installers in this folder as a GitHub release of the
rem installers-only repository, tagged v<version>. Run build.bat first.
rem
rem Usage: publish.bat <owner>/<repo> [release notes]
rem Needs the GitHub CLI, signed in: winget install GitHub.cli, then gh auth login.
rem The repository must be the one named by RELEASES_REPO in src-tauri\src\update.rs.

setlocal EnableExtensions
cd /d "%~dp0"

if "%~1"=="" (echo Usage: publish.bat ^<owner^>/^<repo^> [release notes] & exit /b 1)
set "REPO=%~1"
set "NOTES=%~2"

where gh >nul 2>nul || (echo [error] gh not found. Install it: winget install GitHub.cli & exit /b 1)

for /f "usebackq delims=" %%v in (`node -p "require('./src-tauri/tauri.conf.json').version"`) do set "VERSION=%%v"
if not defined VERSION (echo [error] Cannot read the version from src-tauri\tauri.conf.json. & exit /b 1)

set "EXE=CCDeck_%VERSION%_x64-setup.exe"
set "APK=CCDeck_%VERSION%_android-arm64.apk"
if not exist "%EXE%" (echo [error] Not found: %EXE%. Run build.bat first. & exit /b 1)
if not exist "%APK%" (echo [error] Not found: %APK%. Run build.bat first. & exit /b 1)

echo Publishing CCDeck %VERSION% to %REPO%
gh release create "v%VERSION%" "%EXE%" "%APK%" --repo "%REPO%" --title "CCDeck %VERSION%" --notes "%NOTES%" || (echo Publish failed. & exit /b 1)
echo Done.
endlocal

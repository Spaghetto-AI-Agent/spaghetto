@echo off
echo 🤖 Spaghetto Agent - Quick Start
echo ======================================
echo.

REM Check if .env exists
if not exist .env (
    echo ⚠️  No .env file found. Creating from template...
    copy .env.example .env
    echo ✅ Created .env file
    echo.
    echo 📝 Please edit .env and add your API keys:
    echo    - ANTHROPIC_API_KEY
    echo    - GITHUB_TOKEN
    echo    - GITHUB_WEBHOOK_SECRET
    echo.
    pause
)

REM Check if node_modules exists
if not exist node_modules (
    echo 📦 Installing dependencies...
    call npm install
    echo ✅ Dependencies installed
    echo.
)

REM Build the project
echo 🔨 Building TypeScript project...
call npm run build

if %errorlevel% equ 0 (
    echo ✅ Build successful
    echo.
    echo 🚀 Starting Spaghetto Agent...
    echo.
    call npm start
) else (
    echo ❌ Build failed. Please fix errors and try again.
    exit /b 1
)

#!/bin/bash

# Load nvm and switch to Node 23 (required for stable built-in fetch)
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
nvm use 23 2>/dev/null || { echo "❌ Node 23 required. Run: nvm install 23"; exit 1; }
echo ""

echo "🤖 Spaghetto Agent - Quick Start"
echo "======================================"
echo ""

# Check if .env exists
if [ ! -f .env ]; then
    echo "⚠️  No .env file found. Creating from template..."
    cp .env.example .env
    echo "✅ Created .env file"
    echo ""
    echo "📝 Please edit .env and add your API keys:"
    echo "   - OPENAI_API_KEY"
    echo "   - GITHUB_TOKEN"
    echo "   - GITHUB_WEBHOOK_SECRET"
    echo ""
    read -p "Press Enter after updating .env file..."
fi

# Check if node_modules exists
if [ ! -d "node_modules" ]; then
    echo "📦 Installing dependencies..."
    npm install
    echo "✅ Dependencies installed"
    echo ""
fi

# Build the project
echo "🔨 Building TypeScript project..."
npm run build

if [ $? -eq 0 ]; then
    echo "✅ Build successful"
    echo ""
    echo "🚀 Starting Spaghetto Agent..."
    echo ""
    npm start
else
    echo "❌ Build failed. Please fix errors and try again."
    exit 1
fi

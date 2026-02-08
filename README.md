# 🍝 Spaghetto Agent

AI-powered code review bot for GitHub pull requests. Uses OpenAI GPT-4o with agentic tool-use to autonomously analyze PRs, explore the codebase, check CI/CD status, and post detailed inline review comments.

## Features

- **Agentic reviews** — the AI autonomously decides what to inspect, reads files, searches code, and explores project structure before posting comments
- **Inline comments** — posts review comments on specific lines with severity levels (critical, high, medium, low, info)
- **Comment replies** — responds to follow-up questions on its own review comments and @mentions
- **CI/CD awareness** — checks GitHub Actions, commit statuses, and merge/conflict status
- **Web search** — looks up documentation, changelogs, and best practices via DuckDuckGo
- **Long-term memory** — remembers past feedback and project patterns across reviews (Redis-backed)
- **Language-agnostic** — works with any programming language or framework

## Prerequisites

- **Node.js** >= 23.0.0
- **Redis** (for long-term memory)
- **OpenAI API key** ([platform.openai.com](https://platform.openai.com))
- **GitHub App** or **Personal Access Token**

## GitHub App Setup

A GitHub App is the recommended auth method — comments appear as a bot account instead of your personal account.

### 1. Create the App

1. Go to **GitHub Settings → Developer settings → GitHub Apps → New GitHub App**
2. Fill in:
   - **Name**: whatever you want (e.g. `spaghetto-agent`)
   - **Homepage URL**: your server URL or `https://github.com`
   - **Webhook URL**: your server's public URL + `/webhook` (e.g. `https://your-server.com/webhook`)
   - **Webhook secret**: generate a random string (you'll need this later)
3. Set permissions:

   | Permission          | Access       |
   | ------------------- | ------------ |
   | **Pull requests**   | Read & write |
   | **Issues**          | Read & write |
   | **Contents**        | Read-only    |
   | **Checks**          | Read-only    |
   | **Commit statuses** | Read-only    |
   | **Metadata**        | Read-only    |

4. Subscribe to events:
   - `Pull request`
   - `Pull request review comment`
   - `Issue comment`
5. Click **Create GitHub App**

### 2. Generate a Private Key

1. On the App settings page, scroll to **Private keys**
2. Click **Generate a private key** — a `.pem` file will download
3. Keep this file safe

### 3. Install the App

1. Go to your App's page → **Install App**
2. Select the account/org and choose which repositories to grant access to
3. Note the **Installation ID** from the URL: `https://github.com/settings/installations/<INSTALLATION_ID>`

### 4. Collect Your Credentials

You need three values from the App:

- **App ID** — shown on the App settings page (General → About)
- **Private Key** — the contents of the `.pem` file you downloaded
- **Installation ID** — from the installation URL

## Environment Variables

Create a `.env` file in the project root:

```env
# Required
OPENAI_API_KEY=sk-...
GITHUB_WEBHOOK_SECRET=your-webhook-secret

# GitHub App auth (recommended)
GITHUB_APP_ID=123456
GITHUB_PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----\n...\n-----END RSA PRIVATE KEY-----"
GITHUB_INSTALLATION_ID=12345678

# OR Personal Access Token auth (simpler but comments appear as your account)
# GITHUB_TOKEN=ghp_...

# Optional
REDIS_URL=redis://localhost:6379
PORT=3000
```

> **Note**: Use either GitHub App auth (`GITHUB_APP_ID` + `GITHUB_PRIVATE_KEY` + `GITHUB_INSTALLATION_ID`) **or** PAT auth (`GITHUB_TOKEN`), not both. If both are set, App auth takes priority.

## Running Locally

```bash
# Install dependencies
npm install

# Build
npm run build

# Start Redis (if not already running)
redis-server &

# Start the bot
npm start
```

The server will listen on `http://localhost:3000/webhook`.

### Exposing the Webhook

GitHub needs to reach your server. For local development, use a tunnel:

```bash
# Using ngrok
ngrok http 3000

# Using cloudflared
cloudflared tunnel --url http://localhost:3000
```

Copy the public URL and set it as your GitHub App's webhook URL (append `/webhook`).

### Development Mode

```bash
npm run dev
```

Uses `tsx watch` to auto-reload on file changes.

## Docker

The easiest way to run in production:

```bash
# Clone the repo
git clone https://github.com/your-username/ai-code-review.git
cd ai-code-review

# Create .env file with your credentials (see above)

# Start everything (app + Redis)
docker compose up -d
```

This spins up:

- The bot on port `3000`
- Redis on port `6379` with persistent storage

### Build and Run Manually

```bash
docker build -t spaghetto-agent .
docker run -p 3000:3000 --env-file .env spaghetto-agent
```

## How It Works

1. A PR is opened (or updated) → GitHub sends a webhook event
2. The bot fetches the PR diff and file contents
3. The AI agent enters an autonomous loop where it can:
   - Read any file in the repo
   - Search the codebase
   - List directory structures
   - Check CI/CD pipeline status
   - Check merge/conflict status
   - Search the web for documentation
   - Post inline review comments
4. The agent submits a final summary review (approve / request changes / comment)
5. When users reply to the bot's comments or @mention it, the agent responds with full context of the conversation thread

## License

MIT

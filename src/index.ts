import dotenv from 'dotenv';
import { WebhookServer } from './github/webhook';

dotenv.config();

const alwaysRequired = ['OPENAI_API_KEY', 'GITHUB_WEBHOOK_SECRET', 'REDIS_URL'];

for (const varName of alwaysRequired) {
  if (!process.env[varName]) {
    console.error(`❌ Error: ${varName} is not set in environment variables`);
    process.exit(1);
  }
}

const hasAppAuth =
  process.env.GITHUB_APP_ID &&
  process.env.GITHUB_PRIVATE_KEY &&
  process.env.GITHUB_INSTALLATION_ID;

const hasTokenAuth = !!process.env.GITHUB_TOKEN;

if (!hasAppAuth && !hasTokenAuth) {
  console.error(
    '❌ Error: Provide either GITHUB_APP_ID + GITHUB_PRIVATE_KEY + GITHUB_INSTALLATION_ID (bot) ' +
      'or GITHUB_TOKEN (PAT). App auth is recommended so comments appear as a bot.'
  );
  process.exit(1);
}

if (hasAppAuth) {
  console.log('🤖 Using GitHub App authentication (bot identity)');
} else {
  console.log('👤 Using GitHub PAT authentication (personal account)');
}

const PORT = parseInt(process.env.PORT || '3000', 10);

const server = new WebhookServer({
  port: PORT,
  secret: process.env.GITHUB_WEBHOOK_SECRET!,
  githubToken: process.env.GITHUB_TOKEN,
  githubAppId: hasAppAuth ? Number(process.env.GITHUB_APP_ID) : undefined,
  githubPrivateKey: process.env.GITHUB_PRIVATE_KEY,
  githubInstallationId: hasAppAuth
    ? Number(process.env.GITHUB_INSTALLATION_ID)
    : undefined,
  openaiApiKey: process.env.OPENAI_API_KEY!,
  redisUrl: process.env.REDIS_URL!,
});

const gracefulShutdown = async (signal: string) => {
  console.log(`🛑 ${signal} received, shutting down gracefully...`);
  await server.shutdown();
  process.exit(0);
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

server.start();

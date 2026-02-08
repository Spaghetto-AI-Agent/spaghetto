import express, { Request, Response } from 'express';
import { createNodeMiddleware, Webhooks } from '@octokit/webhooks';
import {
  PullRequestOpenedEvent,
  PullRequestSynchronizeEvent,
} from '@octokit/webhooks-types';
import { CodeReviewAgent } from '../reviewer/agent';

export interface WebhookServerConfig {
  port: number;
  secret: string;
  /** PAT — used if GitHub App fields are not provided */
  githubToken?: string;
  /** GitHub App ID */
  githubAppId?: number;
  /** GitHub App private key (PEM contents) */
  githubPrivateKey?: string;
  /** GitHub App installation ID */
  githubInstallationId?: number;
  openaiApiKey: string;
  redisUrl: string;
}

export class WebhookServer {
  private app: express.Application;
  private webhooks: Webhooks;
  private config: WebhookServerConfig;
  private reviewAgent: CodeReviewAgent;
  private activeReviews = new Set<string>();

  constructor(config: WebhookServerConfig) {
    this.config = config;
    this.app = express();
    this.webhooks = new Webhooks({
      secret: config.secret,
    });

    this.reviewAgent = new CodeReviewAgent({
      githubToken: config.githubToken,
      githubAppId: config.githubAppId,
      githubPrivateKey: config.githubPrivateKey,
      githubInstallationId: config.githubInstallationId,
      openaiApiKey: config.openaiApiKey,
      redisUrl: config.redisUrl,
    });

    this.setupWebhooks();
    this.setupRoutes();
  }

  private setupWebhooks(): void {
    this.webhooks.onAny(({ id, name }) => {
      console.log(`📨 Webhook received: ${name} (id: ${id})`);
    });

    this.webhooks.on('pull_request.opened', async ({ payload }) => {
      if (payload.pull_request.user?.name === null) {
        payload.pull_request.user.name = undefined;
      }
      await this.handlePullRequest(
        payload as PullRequestOpenedEvent | PullRequestSynchronizeEvent
      );
    });

    this.webhooks.on('pull_request.synchronize', async ({ payload }) => {
      if (payload.pull_request.user?.name === null) {
        payload.pull_request.user.name = undefined;
      }
      await this.handlePullRequest(
        payload as PullRequestOpenedEvent | PullRequestSynchronizeEvent
      );
    });

    this.webhooks.on('pull_request.reopened', async ({ payload }) => {
      if (payload.pull_request.user?.name === null) {
        payload.pull_request.user.name = undefined;
      }
      await this.handlePullRequest(
        payload as unknown as PullRequestOpenedEvent | PullRequestSynchronizeEvent
      );
    });

    this.webhooks.on('pull_request_review_comment.created', async ({ payload }) => {
      const comment = payload.comment;
      const pr = payload.pull_request;
      const repo = payload.repository;

      if (!(comment as any).in_reply_to_id) return;

      await this.handleCommentReply({
        owner: repo.owner.login,
        repo: repo.name,
        pullNumber: pr.number,
        commentId: (comment as any).in_reply_to_id,
        userComment: comment.body,
        userName: comment.user?.login || 'unknown',
        replyMethod: 'review_comment',
        filePath: comment.path,
        fileLine: comment.line ?? comment.original_line ?? null,
      });
    });

    this.webhooks.on('issue_comment.created', async ({ payload }) => {
      if (!payload.issue.pull_request) return;

      await this.handleCommentReply({
        owner: payload.repository.owner.login,
        repo: payload.repository.name,
        pullNumber: payload.issue.number,
        commentId: payload.comment.id,
        userComment: payload.comment.body,
        userName: payload.comment.user?.login || 'unknown',
        replyMethod: 'issue_comment',
      });
    });
  }

  private async handlePullRequest(
    event: PullRequestOpenedEvent | PullRequestSynchronizeEvent
  ): Promise<void> {
    const { pull_request, repository } = event;
    const prKey = `${repository.full_name}#${pull_request.number}`;

    if (this.activeReviews.has(prKey)) {
      console.log(`⏭️  Skipping PR #${pull_request.number} — already being reviewed`);
      return;
    }

    this.activeReviews.add(prKey);
    console.log(`📝 Received PR #${pull_request.number} from ${repository.full_name}`);

    try {
      await this.reviewAgent.reviewPullRequest({
        owner: repository.owner.login,
        repo: repository.name,
        pullNumber: pull_request.number,
      });

      console.log(`✅ Review completed for PR #${pull_request.number}`);
    } catch (error) {
      console.error(`❌ Failed to review PR #${pull_request.number}:`, error);

      try {
        await this.reviewAgent.postErrorComment(
          repository.owner.login,
          repository.name,
          pull_request.number,
          'An error occurred while reviewing this PR. Please check the logs.'
        );
      } catch (commentError) {
        console.error('Failed to post error comment:', commentError);
      }
    } finally {
      this.activeReviews.delete(prKey);
    }
  }

  private async handleCommentReply(params: {
    owner: string;
    repo: string;
    pullNumber: number;
    commentId: number;
    userComment: string;
    userName: string;
    replyMethod: 'review_comment' | 'issue_comment';
    filePath?: string;
    fileLine?: number | null;
  }): Promise<void> {
    const replyKey = `reply:${params.owner}/${params.repo}#${params.commentId}:${Date.now()}`;

    if (this.activeReviews.has(replyKey)) return;
    this.activeReviews.add(replyKey);

    console.log(
      `💬 Received comment reply from @${params.userName} on PR #${params.pullNumber}`
    );

    try {
      await this.reviewAgent.handleCommentReply(params);
      console.log(`✅ Reply posted for comment on PR #${params.pullNumber}`);
    } catch (error) {
      console.error(`❌ Failed to reply to comment on PR #${params.pullNumber}:`, error);
    } finally {
      this.activeReviews.delete(replyKey);
    }
  }

  private setupRoutes(): void {
    this.app.use((req: Request, res: Response, next) => {
      const start = Date.now();
      res.on('finish', () => {
        const ms = Date.now() - start;
        console.log(`${req.method} ${req.path} → ${res.statusCode} (${ms}ms)`);
      });
      next();
    });

    // ⚠️ Webhook middleware MUST come before any body parsers (express.json etc.)
    // It needs the raw body to verify GitHub's webhook signature.
    this.app.use(createNodeMiddleware(this.webhooks, { path: '/webhook' }));

    this.app.get('/health', (req: Request, res: Response) => {
      res.json({ status: 'ok', timestamp: new Date().toISOString() });
    });

    this.app.get('/webhook', (req: Request, res: Response) => {
      res.json({
        status: 'ok',
        message: 'Webhook endpoint is active. GitHub will POST events here.',
      });
    });

    this.app.get('/', (req: Request, res: Response) => {
      res.json({
        name: 'Spaghetto Agent',
        version: '1.0.0',
        endpoints: {
          health: '/health',
          webhook: '/webhook',
        },
      });
    });
  }

  start(): void {
    this.app.listen(this.config.port, () => {
      console.log(`🚀 Webhook server listening on port ${this.config.port}`);
      console.log(`📍 Webhook URL: http://localhost:${this.config.port}/webhook`);
    });
  }

  async shutdown(): Promise<void> {
    await this.reviewAgent.shutdown();
  }
}

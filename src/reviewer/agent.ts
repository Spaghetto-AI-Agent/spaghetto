import { Agent } from '../agent/core';
import { GitHubService } from '../github/client';

export interface CodeReviewConfig {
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
  maxToolCalls?: number;
}

export class CodeReviewAgent {
  private github: GitHubService;
  private agent: Agent;

  constructor(config: CodeReviewConfig) {
    this.github = new GitHubService({
      token: config.githubToken,
      appId: config.githubAppId,
      privateKey: config.githubPrivateKey,
      installationId: config.githubInstallationId,
    });
    this.agent = new Agent({
      apiKey: config.openaiApiKey,
      redisUrl: config.redisUrl,
      maxToolCalls: config.maxToolCalls || 25,
    });
  }

  async reviewPullRequest(params: {
    owner: string;
    repo: string;
    pullNumber: number;
  }): Promise<void> {
    const { owner, repo, pullNumber } = params;

    console.log(`🔍 Starting review for PR #${pullNumber}...`);

    const prData = await this.github.getPullRequestData(owner, repo, pullNumber);
    console.log(`📂 Found ${prData.changedFiles.length} changed files`);

    const result = await this.agent.reviewPR(this.github, prData);

    console.log(`📊 Review complete. Agent posted ${result.comments.length} comments`);

    const event =
      result.recommendation === 'approve'
        ? 'APPROVE'
        : result.recommendation === 'request_changes'
          ? 'REQUEST_CHANGES'
          : 'COMMENT';

    await this.github.submitReview(owner, repo, pullNumber, result.summary, event);

    console.log(`✨ Review posted for PR #${pullNumber}`);
  }

  async postErrorComment(
    owner: string,
    repo: string,
    pullNumber: number,
    errorMessage: string
  ): Promise<void> {
    const body = `## ❌ Spaghetto Error\n\n${errorMessage}\n\n*This is an automated message from the Spaghetto Agent.*`;
    await this.github.postGeneralComment(owner, repo, pullNumber, body);
  }

  async storeUserFeedback(
    owner: string,
    repo: string,
    feedback: string,
    pullNumber?: number
  ): Promise<void> {
    const repoKey = `${owner}/${repo}`;
    await this.agent.storeUserFeedback(repoKey, feedback, { pullNumber });
  }

  async handleCommentReply(params: {
    owner: string;
    repo: string;
    pullNumber: number;
    commentId: number;
    userComment: string;
    userName: string;
    replyMethod: 'review_comment' | 'issue_comment';
    /** File path from the webhook payload (review comments only) */
    filePath?: string;
    /** Line number from the webhook payload (review comments only) */
    fileLine?: number | null;
  }): Promise<void> {
    const { owner, repo, pullNumber, commentId, userComment, userName, replyMethod } =
      params;

    const botLogin = await this.github.getAuthenticatedLogin();
    if (userName === botLogin) {
      console.log('   ⏭️ Ignoring own comment');
      return;
    }

    const botLoginLower = botLogin.toLowerCase();
    const commentLower = userComment.toLowerCase();
    const isAgentMentioned =
      commentLower.includes(`@${botLoginLower}`) ||
      commentLower.includes(`@${botLoginLower.replace('[bot]', '')}`);

    let thread: Array<{ body: string; user: string }> = [];
    let filePath: string | undefined = params.filePath;
    let fileLine: number | null = params.fileLine ?? null;

    if (replyMethod === 'review_comment') {
      try {
        const fullThread = await this.github.getReviewCommentThread(
          owner,
          repo,
          pullNumber,
          commentId
        );

        // If bot isn't in the thread AND user didn't @mention us, ignore
        if (!fullThread.some((c) => c.user === botLogin) && !isAgentMentioned) {
          console.log('   ⏭️ Bot not in this review thread and not mentioned, ignoring');
          return;
        }

        thread = fullThread.map((c) => ({ body: c.body, user: c.user }));

        if (!filePath) {
          try {
            const rootComment = await this.github.getReviewComment(
              owner,
              repo,
              commentId
            );
            filePath = rootComment.path;
            fileLine = rootComment.line;
          } catch {
            console.log('   ⚠️ Could not fetch root comment for file context');
          }
        }
      } catch (error) {
        console.warn(
          '   ⚠️ Could not fetch full thread, continuing with partial context'
        );
        // Fall back to just the user's comment
        if (!isAgentMentioned) {
          console.log('   ⏭️ Thread unavailable and bot not mentioned, ignoring');
          return;
        }
        thread = [{ body: userComment, user: userName }];
      }
    } else {
      let isQuoteReplyToBot = false;

      if (!isAgentMentioned) {
        const quotedLines = userComment
          .split('\n')
          .filter((l) => l.startsWith('> '))
          .map((l) => l.slice(2).trim())
          .filter((l) => l.length > 0);

        if (quotedLines.length > 0) {
          const botBodies = await this.github.getBotCommentsOnPR(
            owner,
            repo,
            pullNumber,
            botLogin
          );
          const quotedText = quotedLines.join(' ').toLowerCase();
          isQuoteReplyToBot = botBodies.some((body) => {
            const bodyLower = body.toLowerCase();
            return quotedLines.some(
              (line) => line.length > 10 && bodyLower.includes(line.toLowerCase())
            );
          });

          if (isQuoteReplyToBot) {
            console.log('   💬 Detected quote-reply to bot comment');
          }
        }
      }

      if (!isAgentMentioned && !isQuoteReplyToBot) {
        console.log('   ⏭️ Bot not mentioned in issue comment, ignoring');
        return;
      }

      try {
        const recentComments = await this.github.listPRComments(
          owner,
          repo,
          pullNumber,
          20
        );
        thread = recentComments.slice(-10);
      } catch {
        thread = [{ body: userComment, user: userName }];
      }
    }

    const headSha = await this.github.getPullRequestHead(owner, repo, pullNumber);

    console.log(
      `   🧠 Handing off to agent (method=${replyMethod}, thread=${thread.length} msgs, mentioned=${isAgentMentioned})`
    );

    await this.agent.respondToComment(this.github, {
      owner,
      repo,
      pullNumber,
      headSha,
      commentId,
      replyMethod,
      thread,
      filePath,
      fileLine,
      userComment,
      userName,
    });
  }

  async shutdown(): Promise<void> {
    await this.agent.shutdown();
  }
}

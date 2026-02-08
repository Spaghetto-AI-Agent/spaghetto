import { Octokit } from '@octokit/rest';
import { createAppAuth } from '@octokit/auth-app';

export interface GitHubAuthOptions {
  token?: string;
  appId?: number;
  privateKey?: string;
  installationId?: number;
}

export interface PullRequestData {
  owner: string;
  repo: string;
  pullNumber: number;
  headSha: string;
  title: string;
  description: string;
  changedFiles: FileChange[];
}

export interface FileChange {
  filename: string;
  status: 'added' | 'modified' | 'removed' | 'renamed';
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
  contents?: string;
}

export interface ReviewComment {
  path: string;
  line: number;
  body: string;
  severity: 'critical' | 'high' | 'medium' | 'low' | 'info';
}

export class GitHubService {
  private octokit: Octokit;
  private authenticatedLogin: string | null = null;
  private isAppAuth: boolean = false;

  constructor(auth: GitHubAuthOptions) {
    if (auth.appId && auth.privateKey && auth.installationId) {
      this.isAppAuth = true;
      this.octokit = new Octokit({
        authStrategy: createAppAuth,
        auth: {
          appId: auth.appId,
          privateKey: auth.privateKey,
          installationId: auth.installationId,
        },
      });
    } else if (auth.token) {
      this.octokit = new Octokit({ auth: auth.token });
    } else {
      throw new Error(
        'GitHubService requires either a token or appId + privateKey + installationId'
      );
    }
  }

  async getPullRequestData(
    owner: string,
    repo: string,
    pullNumber: number
  ): Promise<PullRequestData> {
    const { data: pr } = await this.octokit.pulls.get({
      owner,
      repo,
      pull_number: pullNumber,
    });

    const { data: files } = await this.octokit.pulls.listFiles({
      owner,
      repo,
      pull_number: pullNumber,
      per_page: 100,
    });

    const changedFiles: FileChange[] = await Promise.all(
      files.map(async (file) => {
        let contents: string | undefined;

        if (file.status !== 'removed' && this.isTextFile(file.filename)) {
          try {
            const { data } = await this.octokit.repos.getContent({
              owner,
              repo,
              path: file.filename,
              ref: pr.head.sha,
            });

            if ('content' in data && data.content) {
              contents = Buffer.from(data.content, 'base64').toString('utf-8');
            }
          } catch (error) {
            console.error(`Failed to fetch content for ${file.filename}:`, error);
          }
        }

        return {
          filename: file.filename,
          status: file.status as FileChange['status'],
          additions: file.additions,
          deletions: file.deletions,
          changes: file.changes,
          patch: file.patch,
          contents,
        };
      })
    );

    return {
      owner,
      repo,
      pullNumber,
      headSha: pr.head.sha,
      title: pr.title,
      description: pr.body || '',
      changedFiles,
    };
  }

  async postReviewComment(
    owner: string,
    repo: string,
    pullNumber: number,
    comment: ReviewComment
  ): Promise<void> {
    const severityEmoji = {
      critical: '🚨',
      high: '⚠️',
      medium: '⚡',
      low: '💡',
      info: 'ℹ️',
    };

    const body = `${severityEmoji[comment.severity]} **${comment.severity.toUpperCase()}**\n\n${comment.body}`;

    try {
      const commit = await this.octokit.pulls.get({
        owner,
        repo,
        pull_number: pullNumber,
      });
      const commitId = commit.data.head.sha;
      await this.octokit.pulls.createReviewComment({
        owner,
        repo,
        pull_number: pullNumber,
        commit_id: commitId,
        body,
        path: comment.path,
        line: comment.line,
        side: 'RIGHT',
      });
    } catch (error) {
      console.error('Failed to post review comment:', error);
      await this.postGeneralComment(
        owner,
        repo,
        pullNumber,
        `**File: ${comment.path}**\n\n${body}`
      );
    }
  }

  async postGeneralComment(
    owner: string,
    repo: string,
    pullNumber: number,
    body: string
  ): Promise<void> {
    await this.octokit.issues.createComment({
      owner,
      repo,
      issue_number: pullNumber,
      body,
    });
  }

  async getBotCommentsOnPR(
    owner: string,
    repo: string,
    pullNumber: number,
    botLogin: string
  ): Promise<string[]> {
    const bodies: string[] = [];
    try {
      const { data: issueComments } = await this.octokit.issues.listComments({
        owner,
        repo,
        issue_number: pullNumber,
        per_page: 100,
      });
      for (const c of issueComments) {
        if (c.user?.login === botLogin && c.body) bodies.push(c.body);
      }

      const { data: reviewComments } = await this.octokit.pulls.listReviewComments({
        owner,
        repo,
        pull_number: pullNumber,
        per_page: 100,
      });
      for (const c of reviewComments) {
        if (c.user?.login === botLogin && c.body) bodies.push(c.body);
      }
    } catch {
      // non-fatal
    }
    return bodies;
  }

  async listPRComments(
    owner: string,
    repo: string,
    pullNumber: number,
    perPage: number = 20
  ): Promise<Array<{ body: string; user: string }>> {
    try {
      const { data } = await this.octokit.issues.listComments({
        owner,
        repo,
        issue_number: pullNumber,
        per_page: perPage,
      });
      return data.map((c) => ({
        body: c.body || '',
        user: c.user?.login || 'unknown',
      }));
    } catch {
      return [];
    }
  }

  async submitReview(
    owner: string,
    repo: string,
    pullNumber: number,
    body: string,
    event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT' = 'COMMENT'
  ): Promise<void> {
    await this.octokit.pulls.createReview({
      owner,
      repo,
      pull_number: pullNumber,
      body,
      event,
    });
  }

  async getRepoFile(
    owner: string,
    repo: string,
    path: string,
    ref: string
  ): Promise<string | null> {
    try {
      const { data } = await this.octokit.repos.getContent({
        owner,
        repo,
        path,
        ref,
      });

      if ('content' in data && data.content) {
        return Buffer.from(data.content, 'base64').toString('utf-8');
      }
      return null;
    } catch {
      return null;
    }
  }

  async searchRepoCode(
    owner: string,
    repo: string,
    query: string
  ): Promise<Array<{ path: string; snippet: string }>> {
    try {
      const { data } = await this.octokit.rest.search.code({
        q: `${query}+repo:${owner}/${repo}`,
        per_page: 10,
        headers: {
          accept: 'application/vnd.github.text-match+json',
        },
      });

      return data.items.map((item) => ({
        path: item.path,
        snippet:
          item.text_matches?.map((m) => m.fragment).join('\n---\n') || '(no snippet)',
      }));
    } catch (error) {
      console.error('GitHub code search error:', error);
      return [];
    }
  }

  async listRepoDir(
    owner: string,
    repo: string,
    path: string,
    ref: string
  ): Promise<string[]> {
    try {
      const { data } = await this.octokit.repos.getContent({
        owner,
        repo,
        path,
        ref,
      });

      if (Array.isArray(data)) {
        return data.map((item) => (item.type === 'dir' ? `${item.name}/` : item.name));
      }
      return [];
    } catch {
      return [];
    }
  }

  async getAuthenticatedLogin(): Promise<string> {
    if (this.authenticatedLogin) return this.authenticatedLogin;

    if (this.isAppAuth) {
      const { data } = await this.octokit.rest.apps.getAuthenticated();
      this.authenticatedLogin = `${data!.slug}[bot]`;
    } else {
      const { data } = await this.octokit.users.getAuthenticated();
      this.authenticatedLogin = data.login;
    }

    return this.authenticatedLogin;
  }

  async getPullRequestHead(
    owner: string,
    repo: string,
    pullNumber: number
  ): Promise<string> {
    const { data } = await this.octokit.pulls.get({
      owner,
      repo,
      pull_number: pullNumber,
    });
    return data.head.sha;
  }

  async getReviewComment(
    owner: string,
    repo: string,
    commentId: number
  ): Promise<{
    id: number;
    body: string;
    user: string;
    path: string;
    line: number | null;
    in_reply_to_id?: number;
  }> {
    const { data } = await this.octokit.pulls.getReviewComment({
      owner,
      repo,
      comment_id: commentId,
    });
    return {
      id: data.id,
      body: data.body,
      user: data.user?.login || 'unknown',
      path: data.path,
      line: data.line ?? null,
      in_reply_to_id: (data as any).in_reply_to_id,
    };
  }

  async getReviewCommentThread(
    owner: string,
    repo: string,
    pullNumber: number,
    commentId: number
  ): Promise<
    Array<{
      id: number;
      body: string;
      user: string;
      created_at: string;
      in_reply_to_id?: number;
    }>
  > {
    const allComments: Array<{
      id: number;
      body: string;
      user: string;
      created_at: string;
      in_reply_to_id?: number;
    }> = [];
    let page = 1;

    while (true) {
      const { data } = await this.octokit.pulls.listReviewComments({
        owner,
        repo,
        pull_number: pullNumber,
        per_page: 100,
        page,
      });
      if (data.length === 0) break;
      for (const c of data) {
        allComments.push({
          id: c.id,
          body: c.body,
          user: c.user?.login || 'unknown',
          created_at: c.created_at,
          in_reply_to_id: (c as any).in_reply_to_id,
        });
      }
      page++;
    }

    let rootId = commentId;
    const map = new Map(allComments.map((c) => [c.id, c]));
    let current = map.get(commentId);
    while (current?.in_reply_to_id && map.has(current.in_reply_to_id)) {
      rootId = current.in_reply_to_id;
      current = map.get(rootId);
    }

    // Return root + all replies, sorted chronologically
    return allComments
      .filter((c) => c.id === rootId || c.in_reply_to_id === rootId)
      .sort(
        (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
      );
  }

  async replyToReviewComment(
    owner: string,
    repo: string,
    pullNumber: number,
    commentId: number,
    body: string
  ): Promise<void> {
    await this.octokit.pulls.createReplyForReviewComment({
      owner,
      repo,
      pull_number: pullNumber,
      comment_id: commentId,
      body,
    });
  }

  async getCheckRuns(
    owner: string,
    repo: string,
    ref: string
  ): Promise<{
    total: number;
    checks: Array<{
      name: string;
      status: string;
      conclusion: string | null;
      started_at: string | null;
      completed_at: string | null;
      html_url: string | null;
      output_title: string | null;
      output_summary: string | null;
    }>;
  }> {
    try {
      const { data } = await this.octokit.checks.listForRef({
        owner,
        repo,
        ref,
        per_page: 100,
      });

      return {
        total: data.total_count,
        checks: data.check_runs.map((cr) => ({
          name: cr.name,
          status: cr.status,
          conclusion: cr.conclusion ?? null,
          started_at: cr.started_at ?? null,
          completed_at: cr.completed_at ?? null,
          html_url: cr.html_url ?? null,
          output_title: cr.output?.title ?? null,
          output_summary: cr.output?.summary
            ? cr.output.summary.substring(0, 2000)
            : null,
        })),
      };
    } catch (error: any) {
      console.error('Failed to get check runs:', error.message);
      return { total: 0, checks: [] };
    }
  }

  async getCommitStatuses(
    owner: string,
    repo: string,
    ref: string
  ): Promise<{
    state: string;
    statuses: Array<{
      context: string;
      state: string;
      description: string | null;
      target_url: string | null;
    }>;
  }> {
    try {
      const { data } = await this.octokit.repos.getCombinedStatusForRef({
        owner,
        repo,
        ref,
      });

      return {
        state: data.state,
        statuses: data.statuses.map((s) => ({
          context: s.context,
          state: s.state,
          description: s.description ?? null,
          target_url: s.target_url ?? null,
        })),
      };
    } catch (error: any) {
      console.error('Failed to get commit statuses:', error.message);
      return { state: 'unknown', statuses: [] };
    }
  }

  async getPRMergeStatus(
    owner: string,
    repo: string,
    pullNumber: number
  ): Promise<{
    mergeable: boolean | null;
    mergeable_state: string;
    merge_state_status: string;
    rebaseable: boolean | null;
    base_branch: string;
    head_branch: string;
    behind_by: number | null;
    ahead_by: number | null;
  }> {
    try {
      const { data } = await this.octokit.pulls.get({
        owner,
        repo,
        pull_number: pullNumber,
      });

      let behindBy: number | null = null;
      let aheadBy: number | null = null;
      try {
        const { data: comparison } = await this.octokit.repos.compareCommitsWithBasehead({
          owner,
          repo,
          basehead: `${data.base.ref}...${data.head.ref}`,
        });
        behindBy = comparison.behind_by;
        aheadBy = comparison.ahead_by;
      } catch {
        // non-fatal
      }

      return {
        mergeable: data.mergeable ?? null,
        mergeable_state: data.mergeable_state ?? 'unknown',
        merge_state_status: (data as any).merge_state_status ?? 'unknown',
        rebaseable: data.rebaseable ?? null,
        base_branch: data.base.ref,
        head_branch: data.head.ref,
        behind_by: behindBy,
        ahead_by: aheadBy,
      };
    } catch (error: any) {
      console.error('Failed to get PR merge status:', error.message);
      return {
        mergeable: null,
        mergeable_state: 'unknown',
        merge_state_status: 'unknown',
        rebaseable: null,
        base_branch: 'unknown',
        head_branch: 'unknown',
        behind_by: null,
        ahead_by: null,
      };
    }
  }

  private isTextFile(filename: string): boolean {
    const textExtensions = [
      '.ts',
      '.tsx',
      '.js',
      '.jsx',
      '.py',
      '.java',
      '.go',
      '.rs',
      '.c',
      '.cpp',
      '.h',
      '.hpp',
      '.cs',
      '.rb',
      '.php',
      '.swift',
      '.kt',
      '.scala',
      '.sh',
      '.bash',
      '.json',
      '.yaml',
      '.yml',
      '.xml',
      '.html',
      '.css',
      '.scss',
      '.md',
      '.txt',
      '.sql',
    ];

    return textExtensions.some((ext) => filename.toLowerCase().endsWith(ext));
  }
}

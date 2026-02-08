import type OpenAI from 'openai';
import { GitHubService, ReviewComment } from '../github/client';

const WEB_USER_AGENT =
  'Mozilla/5.0 (compatible; SpaghettoBot/1.0; +https://github.com/spaghetto-agent)';

async function fetchWebPage(url: string): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);

  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': WEB_USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/json,text/plain',
      },
      redirect: 'follow',
      signal: controller.signal,
    });

    if (!res.ok) {
      return `[HTTP ${res.status} ${res.statusText}]`;
    }

    const contentType = res.headers.get('content-type') || '';
    const raw = await res.text();

    if (contentType.includes('application/json')) {
      return raw.length > 8000 ? raw.substring(0, 8000) + '\n... [truncated]' : raw;
    }

    const text = raw
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<nav[^>]*>[\s\S]*?<\/nav>/gi, '')
      .replace(/<footer[^>]*>[\s\S]*?<\/footer>/gi, '')
      .replace(/<header[^>]*>[\s\S]*?<\/header>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/\s+/g, ' ')
      .trim();

    return text.length > 8000 ? text.substring(0, 8000) + '\n... [truncated]' : text;
  } catch (err: any) {
    if (err.name === 'AbortError') {
      return '[Request timed out after 15 seconds]';
    }
    return `[Fetch error: ${err.message}]`;
  } finally {
    clearTimeout(timeout);
  }
}

function buildSearchUrl(query: string): string {
  return `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
}

async function webSearch(query: string): Promise<string> {
  console.log(`  🌐 Web search: "${query}"`);
  const html = await fetchWebPage(buildSearchUrl(query));

  if (html.startsWith('[')) {
    return html;
  }

  const cleaned = html.substring(0, 6000);
  return cleaned || '[No results found]';
}

export const AGENT_TOOLS: OpenAI.Chat.Completions.ChatCompletionTool[] = [
  {
    type: 'function',
    function: {
      name: 'think',
      description:
        'Use this tool to reason step-by-step about the code before posting any comments. You MUST call this tool FIRST to analyze the code systematically. Walk through every changed line and every review category. List ALL potential issues you see before posting any comments.',
      parameters: {
        type: 'object',
        properties: {
          analysis: {
            type: 'string',
            description:
              'Your detailed analysis. Go through each review category (bugs, security, runtime errors, API issues, code quality, performance) and list every issue you found with the exact file path and line number. Be exhaustive — do not stop at the first few issues.',
          },
        },
        required: ['analysis'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_file_contents',
      description:
        'Fetch the full contents of ANY file in the repository — not limited to files changed in the PR. Use this to look up function/class definitions referenced in the PR, understand imports, check related modules, or see the full context of a change.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description:
              'The file path relative to the repo root (e.g. "src/utils/helpers.ts").',
          },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_repo_code',
      description:
        'Search for code across the entire repository by keyword, function name, or class name. Use this when the PR references a symbol that you cannot find in the changed files — e.g. if the PR calls getName2(), search for "getName2" to find where it is defined. Returns file paths and code snippets.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description:
              'The search query — a function name, class name, variable, or keyword to look for.',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_repo_dir',
      description:
        'List the files and subdirectories in a repository directory. Use this to explore the project structure and find relevant files when you need more context.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description:
              'The directory path relative to the repo root (e.g. "src/controllers"). Use "" or "." for the root.',
          },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_search',
      description:
        'Search the internet for information. Use this to look up documentation, compatibility tables, changelogs, best practices, security advisories, or any external knowledge you need. Examples: "Python 3.12 new features", "CVE-2024-1234", "React 18 migration guide", "Spring Boot 3 breaking changes".',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description:
              'The search query. Be specific — include version numbers, package names, and what you want to know.',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'fetch_url',
      description:
        'Fetch the content of a specific URL. Use this to read documentation pages, package registry info, release notes, changelogs, or any web page. Useful after web_search to read a specific result in detail, or to check package registries (npm, PyPI, Maven Central, NuGet, crates.io, etc.).',
      parameters: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'The full URL to fetch (must start with http:// or https://).',
          },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_ci_status',
      description:
        'Get the CI/CD pipeline results for the pull request. Returns check runs (GitHub Actions, third-party CI) and commit statuses. Use this to see if tests are passing, builds are succeeding, linting is clean, etc. Call this BEFORE submitting a review to factor in CI results.',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_merge_status',
      description:
        'Get the merge/conflict status of the pull request. Returns whether the PR has merge conflicts, is behind the base branch, and its mergeable state. Use this to check for conflicts and branch freshness.',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'post_review_comment',
      description:
        'Post a review comment on a specific line of a file in the PR. Call this for every issue you find — one call per issue. Do NOT batch multiple issues into one call.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'The file path exactly as listed in changedFiles.',
          },
          line: {
            type: 'number',
            description: 'The line number in the file where the issue is.',
          },
          body: {
            type: 'string',
            description:
              'Clear description of the issue and how to fix it. Be specific and actionable.',
          },
          severity: {
            type: 'string',
            enum: ['critical', 'high', 'medium', 'low', 'info'],
            description: 'Severity of the issue.',
          },
        },
        required: ['path', 'line', 'body', 'severity'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'submit_review',
      description:
        'Submit the final review summary and finish. Call this ONLY after you have posted all individual comments. This ends the review.',
      parameters: {
        type: 'object',
        properties: {
          summary: {
            type: 'string',
            description:
              'A markdown summary of the review. Include a brief overview of what you found.',
          },
          recommendation: {
            type: 'string',
            enum: ['approve', 'request_changes', 'comment'],
            description:
              'Your overall recommendation. Use "request_changes" if you found critical or high severity issues.',
          },
        },
        required: ['summary', 'recommendation'],
      },
    },
  },
];

export interface ToolContext {
  github: GitHubService;
  owner: string;
  repo: string;
  pullNumber: number;
  /** HEAD SHA of the PR branch — used to fetch repo files at the correct version */
  headSha: string;
  /** Map of filename → full contents (pre-fetched PR files, or lazily loaded repo files) */
  fileContents: Map<string, string | undefined>;
  /** Map of filename → patch */
  filePatches: Map<string, string | undefined>;
  /** Comments posted so far in this review */
  postedComments: ReviewComment[];
  /** Set to true when submit_review is called */
  reviewSubmitted: boolean;
  /** The final summary */
  reviewSummary: string;
  /** The final recommendation */
  reviewRecommendation: 'approve' | 'request_changes' | 'comment';
}

export async function executeTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: ToolContext
): Promise<string> {
  switch (toolName) {
    case 'think': {
      const analysis = args.analysis as string;
      console.log(`  🧠 Agent thinking:\n${analysis.substring(0, 500)}...`);
      return `Analysis recorded. IMPORTANT: Before posting any comments or approving, you MUST first investigate the project context. Use list_repo_dir("") to see the project structure, then read key config files to understand the project's runtime version, dependencies, and constraints. Only AFTER understanding the project context should you evaluate the diff and post comments. Do not skip this step.`;
    }

    case 'get_file_contents': {
      const path = args.path as string;

      const prContents = ctx.fileContents.get(path);
      if (prContents) {
        return prContents;
      }

      if (ctx.fileContents.has(path)) {
        return `[File "${path}" exists in the PR but has no readable contents (may be binary or removed).]`;
      }

      console.log(`  📂 Fetching repo file: ${path} @ ${ctx.headSha.substring(0, 7)}`);
      const repoContents = await ctx.github.getRepoFile(
        ctx.owner,
        ctx.repo,
        path,
        ctx.headSha
      );
      if (repoContents) {
        ctx.fileContents.set(path, repoContents);
        return repoContents;
      }

      return `[File "${path}" not found in the repository.]`;
    }

    case 'search_repo_code': {
      const query = args.query as string;
      console.log(`  🔍 Searching repo for: "${query}"`);
      const results = await ctx.github.searchRepoCode(ctx.owner, ctx.repo, query);

      if (results.length === 0) {
        return `No results found for "${query}" in ${ctx.owner}/${ctx.repo}.`;
      }

      return results.map((r) => `### ${r.path}\n${r.snippet}`).join('\n\n---\n\n');
    }

    case 'list_repo_dir': {
      const dirPath = (args.path as string) || '.';
      console.log(`  📁 Listing repo dir: ${dirPath}`);
      const entries = await ctx.github.listRepoDir(
        ctx.owner,
        ctx.repo,
        dirPath,
        ctx.headSha
      );

      if (entries.length === 0) {
        return `Directory "${dirPath}" not found or is empty.`;
      }

      return entries.join('\n');
    }

    case 'web_search': {
      const query = args.query as string;
      return await webSearch(query);
    }

    case 'fetch_url': {
      const url = args.url as string;
      if (!url.startsWith('http://') && !url.startsWith('https://')) {
        return '[Invalid URL: must start with http:// or https://]';
      }
      console.log(`  🌐 Fetching URL: ${url}`);
      return await fetchWebPage(url);
    }

    case 'get_ci_status': {
      console.log(`  🔄 Fetching CI/CD status for ${ctx.headSha.substring(0, 7)}`);
      const [checkRuns, commitStatuses] = await Promise.all([
        ctx.github.getCheckRuns(ctx.owner, ctx.repo, ctx.headSha),
        ctx.github.getCommitStatuses(ctx.owner, ctx.repo, ctx.headSha),
      ]);

      let result = `## CI/CD Pipeline Status\n\n`;

      if (checkRuns.total > 0) {
        result += `### Check Runs (${checkRuns.total} total)\n`;
        for (const cr of checkRuns.checks) {
          const icon =
            cr.conclusion === 'success'
              ? '✅'
              : cr.conclusion === 'failure'
                ? '❌'
                : cr.conclusion === 'cancelled'
                  ? '⏹️'
                  : cr.conclusion === 'skipped'
                    ? '⏭️'
                    : cr.conclusion === 'timed_out'
                      ? '⏰'
                      : cr.status === 'in_progress'
                        ? '🔄'
                        : cr.status === 'queued'
                          ? '⏳'
                          : '❓';
          result += `${icon} **${cr.name}**: ${cr.status}${cr.conclusion ? ` → ${cr.conclusion}` : ''}\n`;
          if (cr.output_title) result += `   Title: ${cr.output_title}\n`;
          if (cr.output_summary)
            result += `   Summary: ${cr.output_summary.substring(0, 500)}\n`;
          if (cr.html_url) result += `   URL: ${cr.html_url}\n`;
        }
      } else {
        result += `### Check Runs\nNo check runs found for this commit.\n`;
      }

      if (commitStatuses.statuses.length > 0) {
        result += `\n### Commit Statuses (combined: ${commitStatuses.state})\n`;
        for (const s of commitStatuses.statuses) {
          const icon =
            s.state === 'success'
              ? '✅'
              : s.state === 'failure'
                ? '❌'
                : s.state === 'pending'
                  ? '⏳'
                  : '❓';
          result += `${icon} **${s.context}**: ${s.state}`;
          if (s.description) result += ` — ${s.description}`;
          if (s.target_url) result += ` (${s.target_url})`;
          result += '\n';
        }
      }

      if (checkRuns.total === 0 && commitStatuses.statuses.length === 0) {
        result += '\nNo CI/CD pipelines found for this pull request.\n';
      }

      return result;
    }

    case 'get_merge_status': {
      console.log(`  🔀 Fetching merge status for PR #${ctx.pullNumber}`);
      const status = await ctx.github.getPRMergeStatus(
        ctx.owner,
        ctx.repo,
        ctx.pullNumber
      );

      let result = `## Merge Status for PR #${ctx.pullNumber}\n\n`;
      result += `**Branches:** ${status.head_branch} → ${status.base_branch}\n`;
      result += `**Mergeable:** ${status.mergeable === null ? 'computing...' : status.mergeable ? 'Yes ✅' : 'No ❌ (has conflicts)'}\n`;
      result += `**Mergeable state:** ${status.mergeable_state}\n`;
      if (status.rebaseable !== null)
        result += `**Rebaseable:** ${status.rebaseable ? 'Yes' : 'No'}\n`;
      if (status.ahead_by !== null)
        result += `**Ahead of base:** ${status.ahead_by} commits\n`;
      if (status.behind_by !== null)
        result += `**Behind base:** ${status.behind_by} commits\n`;

      if (status.mergeable === false) {
        result += `\n⚠️ **This PR has merge conflicts** that must be resolved before merging.\n`;
      }
      if (status.behind_by !== null && status.behind_by > 0) {
        result += `\n⚠️ **This branch is ${status.behind_by} commits behind ${status.base_branch}.** Consider rebasing or merging the base branch.\n`;
      }

      return result;
    }

    case 'post_review_comment': {
      const comment: ReviewComment = {
        path: args.path as string,
        line: args.line as number,
        body: args.body as string,
        severity: args.severity as ReviewComment['severity'],
      };

      try {
        await ctx.github.postReviewComment(ctx.owner, ctx.repo, ctx.pullNumber, comment);
        ctx.postedComments.push(comment);
        console.log(
          `  💬 Posted comment on ${comment.path}:${comment.line} [${comment.severity}]`
        );
        return `Comment posted on ${comment.path} line ${comment.line} (${comment.severity}): ${comment.body.substring(0, 80)}...`;
      } catch (error: any) {
        console.error(
          `  ❌ Failed to post comment on ${comment.path}:${comment.line}:`,
          error.message
        );
        ctx.postedComments.push(comment);
        return `Comment recorded (GitHub API error, will be included in summary): ${comment.body.substring(0, 80)}...`;
      }
    }

    case 'submit_review': {
      ctx.reviewSubmitted = true;
      ctx.reviewSummary = args.summary as string;
      ctx.reviewRecommendation =
        args.recommendation as ToolContext['reviewRecommendation'];
      console.log(`  📝 Review submitted: ${ctx.reviewRecommendation}`);
      return 'Review submitted successfully.';
    }

    default:
      return `Unknown tool: ${toolName}`;
  }
}

export const REPLY_TOOLS: OpenAI.Chat.Completions.ChatCompletionTool[] = [
  {
    type: 'function',
    function: {
      name: 'think',
      description:
        "Reason about the user's reply and plan your response. Consider what they are asking, whether they have a valid point, and what additional context you might need.",
      parameters: {
        type: 'object',
        properties: {
          analysis: {
            type: 'string',
            description:
              "Your reasoning about the user's comment, the original review context, and what you should reply.",
          },
        },
        required: ['analysis'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_file_contents',
      description:
        'Fetch the full contents of any file in the repository for additional context.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'File path relative to the repo root.',
          },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_repo_code',
      description:
        'Search for code across the repository by keyword, function name, or class name.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'The search query.',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_repo_dir',
      description: 'List the files and subdirectories in a repository directory.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Directory path relative to the repo root.',
          },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_search',
      description:
        'Search the internet for information. Use this to look up documentation, compatibility tables, changelogs, best practices, security advisories, or any external knowledge you need.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description:
              'The search query. Be specific — include version numbers, package names, and what you want to know.',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'fetch_url',
      description:
        'Fetch the content of a specific URL. Use this to read documentation pages, package registry info, changelogs, or any web page.',
      parameters: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'The full URL to fetch (must start with http:// or https://).',
          },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_ci_status',
      description:
        'Get the CI/CD pipeline results for the pull request. Returns check runs (GitHub Actions, third-party CI) and commit statuses.',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_merge_status',
      description:
        'Get the merge/conflict status of the pull request. Returns whether the PR has merge conflicts and is behind the base branch.',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'post_reply',
      description:
        "Post your reply to the user's comment. This ends the conversation turn. Make your reply helpful, specific, and conversational.",
      parameters: {
        type: 'object',
        properties: {
          body: {
            type: 'string',
            description:
              "Your reply message in markdown. Be concise, helpful, and address the user's point directly.",
          },
        },
        required: ['body'],
      },
    },
  },
];

export interface ReplyToolContext {
  github: GitHubService;
  owner: string;
  repo: string;
  pullNumber: number;
  headSha: string;
  fileContents: Map<string, string | undefined>;
  /** The comment ID to reply to (must be the thread root for review comments) */
  commentId: number;
  /** How to post the reply */
  replyMethod: 'review_comment' | 'issue_comment';
  /** Set to true when post_reply is called */
  replyPosted: boolean;
  /** The reply body */
  replyBody: string;
}

export async function executeReplyTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: ReplyToolContext
): Promise<string> {
  switch (toolName) {
    case 'think': {
      const analysis = args.analysis as string;
      console.log(`  🧠 Agent thinking (reply):\n${analysis.substring(0, 300)}...`);
      return 'Analysis recorded. Now you MUST investigate the code before replying. Use list_repo_dir, search_repo_code, and get_file_contents to read the relevant source files. Do NOT post a reply until you have read the actual code.';
    }

    case 'get_file_contents': {
      const path = args.path as string;
      const cached = ctx.fileContents.get(path);
      if (cached) return cached;
      if (ctx.fileContents.has(path)) {
        return `[File "${path}" has no readable contents.]`;
      }
      console.log(`  📂 Fetching repo file: ${path}`);
      const contents = await ctx.github.getRepoFile(
        ctx.owner,
        ctx.repo,
        path,
        ctx.headSha
      );
      if (contents) {
        ctx.fileContents.set(path, contents);
        return contents;
      }
      return `[File "${path}" not found in the repository.]`;
    }

    case 'search_repo_code': {
      const query = args.query as string;
      console.log(`  🔍 Searching repo for: "${query}"`);
      const results = await ctx.github.searchRepoCode(ctx.owner, ctx.repo, query);
      if (results.length === 0) {
        return `No results found for "${query}".`;
      }
      return results.map((r) => `### ${r.path}\n${r.snippet}`).join('\n\n---\n\n');
    }

    case 'list_repo_dir': {
      const dirPath = (args.path as string) || '.';
      console.log(`  📁 Listing repo dir: ${dirPath}`);
      const entries = await ctx.github.listRepoDir(
        ctx.owner,
        ctx.repo,
        dirPath,
        ctx.headSha
      );
      if (entries.length === 0) {
        return `Directory "${dirPath}" not found or is empty.`;
      }
      return entries.join('\n');
    }

    case 'web_search': {
      const query = args.query as string;
      return await webSearch(query);
    }

    case 'fetch_url': {
      const url = args.url as string;
      if (!url.startsWith('http://') && !url.startsWith('https://')) {
        return '[Invalid URL: must start with http:// or https://]';
      }
      console.log(`  🌐 Fetching URL: ${url}`);
      return await fetchWebPage(url);
    }

    case 'get_ci_status': {
      console.log(`  🔄 Fetching CI/CD status for ${ctx.headSha.substring(0, 7)}`);
      const [checkRuns, commitStatuses] = await Promise.all([
        ctx.github.getCheckRuns(ctx.owner, ctx.repo, ctx.headSha),
        ctx.github.getCommitStatuses(ctx.owner, ctx.repo, ctx.headSha),
      ]);

      let result = `## CI/CD Pipeline Status\n\n`;
      if (checkRuns.total > 0) {
        result += `### Check Runs (${checkRuns.total} total)\n`;
        for (const cr of checkRuns.checks) {
          const icon =
            cr.conclusion === 'success'
              ? '✅'
              : cr.conclusion === 'failure'
                ? '❌'
                : cr.conclusion === 'cancelled'
                  ? '⏹️'
                  : cr.conclusion === 'skipped'
                    ? '⏭️'
                    : cr.status === 'in_progress'
                      ? '🔄'
                      : cr.status === 'queued'
                        ? '⏳'
                        : '❓';
          result += `${icon} **${cr.name}**: ${cr.status}${cr.conclusion ? ` → ${cr.conclusion}` : ''}\n`;
          if (cr.output_title) result += `   Title: ${cr.output_title}\n`;
          if (cr.output_summary)
            result += `   Summary: ${cr.output_summary.substring(0, 500)}\n`;
          if (cr.html_url) result += `   URL: ${cr.html_url}\n`;
        }
      } else {
        result += `No check runs found.\n`;
      }
      if (commitStatuses.statuses.length > 0) {
        result += `\n### Commit Statuses (combined: ${commitStatuses.state})\n`;
        for (const s of commitStatuses.statuses) {
          const icon =
            s.state === 'success'
              ? '✅'
              : s.state === 'failure'
                ? '❌'
                : s.state === 'pending'
                  ? '⏳'
                  : '❓';
          result += `${icon} **${s.context}**: ${s.state}`;
          if (s.description) result += ` — ${s.description}`;
          result += '\n';
        }
      }
      if (checkRuns.total === 0 && commitStatuses.statuses.length === 0) {
        result += '\nNo CI/CD pipelines found for this pull request.\n';
      }
      return result;
    }

    case 'get_merge_status': {
      console.log(`  🔀 Fetching merge status for PR #${ctx.pullNumber}`);
      const status = await ctx.github.getPRMergeStatus(
        ctx.owner,
        ctx.repo,
        ctx.pullNumber
      );

      let result = `## Merge Status for PR #${ctx.pullNumber}\n\n`;
      result += `**Branches:** ${status.head_branch} → ${status.base_branch}\n`;
      result += `**Mergeable:** ${status.mergeable === null ? 'computing...' : status.mergeable ? 'Yes ✅' : 'No ❌ (has conflicts)'}\n`;
      result += `**Mergeable state:** ${status.mergeable_state}\n`;
      if (status.ahead_by !== null)
        result += `**Ahead of base:** ${status.ahead_by} commits\n`;
      if (status.behind_by !== null)
        result += `**Behind base:** ${status.behind_by} commits\n`;
      if (status.mergeable === false) {
        result += `\n⚠️ **This PR has merge conflicts** that must be resolved before merging.\n`;
      }
      if (status.behind_by !== null && status.behind_by > 0) {
        result += `\n⚠️ **This branch is ${status.behind_by} commits behind ${status.base_branch}.**\n`;
      }
      return result;
    }

    case 'post_reply': {
      const body = args.body as string;
      try {
        if (ctx.replyMethod === 'review_comment') {
          await ctx.github.replyToReviewComment(
            ctx.owner,
            ctx.repo,
            ctx.pullNumber,
            ctx.commentId,
            body
          );
        } else {
          await ctx.github.postGeneralComment(ctx.owner, ctx.repo, ctx.pullNumber, body);
        }
        ctx.replyPosted = true;
        ctx.replyBody = body;
        console.log(`  💬 Reply posted`);
        return 'Reply posted successfully.';
      } catch (error: any) {
        console.error(`  ❌ Failed to post reply:`, error.message);
        ctx.replyPosted = true;
        ctx.replyBody = body;
        return `Reply recorded but GitHub API error: ${error.message}`;
      }
    }

    default:
      return `Unknown tool: ${toolName}`;
  }
}

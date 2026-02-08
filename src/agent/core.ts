import OpenAI from 'openai';
import Redis from 'ioredis';
import { ShortTermMemory, LongTermMemory } from './memory';
import {
  AGENT_TOOLS,
  ToolContext,
  executeTool,
  REPLY_TOOLS,
  ReplyToolContext,
  executeReplyTool,
} from './tools';
import { GitHubService, PullRequestData, ReviewComment } from '../github/client';

export interface AgentConfig {
  apiKey: string;
  model?: string;
  maxToolCalls?: number;
  temperature?: number;
  redisUrl: string;
}

export class Agent {
  private client: OpenAI;
  private longTermMemory: LongTermMemory;
  private config: Required<AgentConfig>;

  constructor(config: AgentConfig) {
    this.client = new OpenAI({
      apiKey: config.apiKey,
      timeout: 5 * 60 * 1000,
      maxRetries: 3,
    });

    this.config = {
      apiKey: config.apiKey,
      model: config.model || 'gpt-4o',
      maxToolCalls: config.maxToolCalls || 25,
      temperature: config.temperature || 0.2,
      redisUrl: config.redisUrl,
    };

    const redis = new Redis(config.redisUrl);
    this.longTermMemory = new LongTermMemory(redis);
  }

  async reviewPR(
    github: GitHubService,
    prData: PullRequestData
  ): Promise<{ comments: ReviewComment[]; summary: string; recommendation: string }> {
    const repoKey = `${prData.owner}/${prData.repo}`;
    const shortTerm = new ShortTermMemory();
    const longTermContext = await this.longTermMemory.toContextString(repoKey);

    const toolCtx: ToolContext = {
      github,
      owner: prData.owner,
      repo: prData.repo,
      pullNumber: prData.pullNumber,
      headSha: prData.headSha,
      fileContents: new Map(prData.changedFiles.map((f) => [f.filename, f.contents])),
      filePatches: new Map(prData.changedFiles.map((f) => [f.filename, f.patch])),
      postedComments: [],
      reviewSubmitted: false,
      reviewSummary: '',
      reviewRecommendation: 'comment',
    };

    const systemMessage = this.buildSystemPrompt(prData, longTermContext);

    const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
      { role: 'system', content: systemMessage },
      { role: 'user', content: this.buildInitialUserMessage(prData) },
    ];

    console.log(`🤖 Agent starting review of PR #${prData.pullNumber}`);

    let toolCallCount = 0;
    let hasThought = false;

    while (!toolCtx.reviewSubmitted && toolCallCount < this.config.maxToolCalls) {
      const toolChoice: OpenAI.Chat.Completions.ChatCompletionToolChoiceOption =
        !hasThought ? { type: 'function', function: { name: 'think' } } : 'auto';

      const response = await this.client.chat.completions.create({
        model: this.config.model,
        temperature: this.config.temperature,
        max_tokens: 4096,
        tools: AGENT_TOOLS,
        tool_choice: toolChoice,
        messages,
      });

      const choice = response.choices[0];
      const assistantMessage = choice.message;
      messages.push(assistantMessage);

      if (assistantMessage.tool_calls && assistantMessage.tool_calls.length > 0) {
        for (const toolCall of assistantMessage.tool_calls) {
          toolCallCount++;
          const fnName = toolCall.function.name;
          const fnArgs = JSON.parse(toolCall.function.arguments);

          console.log(
            `   🔧 [${toolCallCount}] ${fnName}(${JSON.stringify(fnArgs).substring(0, 100)})`
          );

          if (fnName === 'think') {
            hasThought = true;
          }

          shortTerm.add({
            type: 'action',
            content: `Tool call: ${fnName}(${JSON.stringify(fnArgs).substring(0, 200)})`,
          });

          const result = await executeTool(fnName, fnArgs, toolCtx);

          messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: result,
          });

          shortTerm.add({
            type: 'result',
            content: `${fnName} → ${result.substring(0, 200)}`,
          });

          if (fnName === 'submit_review') {
            break;
          }
        }
      } else if (choice.finish_reason === 'stop') {
        console.log('   ⚠️ Agent stopped without submitting, nudging...');
        messages.push({
          role: 'user',
          content:
            'You stopped without calling submit_review. Please either post more comments if you found issues, or call submit_review to finish the review.',
        });
      }
    }

    if (!toolCtx.reviewSubmitted) {
      console.log(
        `   ⚠️ Agent hit max tool calls (${this.config.maxToolCalls}), force-finishing`
      );
      toolCtx.reviewSubmitted = true;
      toolCtx.reviewSummary = this.generateFallbackSummary(toolCtx.postedComments);
      toolCtx.reviewRecommendation = toolCtx.postedComments.some(
        (c) => c.severity === 'critical' || c.severity === 'high'
      )
        ? 'request_changes'
        : 'comment';
    }

    console.log(
      `   ✅ Agent finished: ${toolCtx.postedComments.length} comments, recommendation: ${toolCtx.reviewRecommendation}`
    );

    try {
      await this.reflect(toolCtx, repoKey);
    } catch (err) {
      console.error('   ⚠️ Reflection failed (non-fatal):', err);
    }

    return {
      comments: toolCtx.postedComments,
      summary: toolCtx.reviewSummary,
      recommendation: toolCtx.reviewRecommendation,
    };
  }

  async respondToComment(
    github: GitHubService,
    params: {
      owner: string;
      repo: string;
      pullNumber: number;
      headSha: string;
      commentId: number;
      replyMethod: 'review_comment' | 'issue_comment';
      thread: Array<{ body: string; user: string }>;
      filePath?: string;
      fileLine?: number | null;
      userComment: string;
      userName: string;
    }
  ): Promise<{ reply: string }> {
    const repoKey = `${params.owner}/${params.repo}`;
    const longTermContext = await this.longTermMemory.toContextString(repoKey);

    const toolCtx: ReplyToolContext = {
      github,
      owner: params.owner,
      repo: params.repo,
      pullNumber: params.pullNumber,
      headSha: params.headSha,
      fileContents: new Map(),
      commentId: params.commentId,
      replyMethod: params.replyMethod,
      replyPosted: false,
      replyBody: '',
    };

    const systemPrompt = this.buildReplySystemPrompt(longTermContext);
    const userMessage = this.buildReplyUserMessage(params);

    const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userMessage },
    ];

    console.log(`💬 Agent responding to comment on PR #${params.pullNumber}`);

    let toolCallCount = 0;
    const maxCalls = 20;
    let hasThought = false;

    while (!toolCtx.replyPosted && toolCallCount < maxCalls) {
      const toolChoice: OpenAI.Chat.Completions.ChatCompletionToolChoiceOption =
        !hasThought ? { type: 'function', function: { name: 'think' } } : 'auto';

      const response = await this.client.chat.completions.create({
        model: this.config.model,
        temperature: this.config.temperature,
        max_tokens: 4096,
        tools: REPLY_TOOLS,
        tool_choice: toolChoice,
        messages,
      });

      const choice = response.choices[0];
      const assistantMessage = choice.message;
      messages.push(assistantMessage);

      if (assistantMessage.tool_calls && assistantMessage.tool_calls.length > 0) {
        for (const toolCall of assistantMessage.tool_calls) {
          toolCallCount++;
          const fnName = toolCall.function.name;
          const fnArgs = JSON.parse(toolCall.function.arguments);
          console.log(
            `   🔧 [reply:${toolCallCount}] ${fnName}(${JSON.stringify(fnArgs).substring(0, 100)})`
          );

          if (fnName === 'think') {
            hasThought = true;
          }

          const result = await executeReplyTool(fnName, fnArgs, toolCtx);
          messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: result,
          });

          if (fnName === 'post_reply') break;
        }
      } else if (choice.finish_reason === 'stop') {
        messages.push({
          role: 'user',
          content: 'Please post your reply using the post_reply tool.',
        });
      }
    }

    if (!toolCtx.replyPosted) {
      console.log('   ⚠️ Agent did not post a reply, posting fallback');
      const fallback =
        'I was not able to generate a proper reply, but I understand your comment. If you have further questions or need clarification, please let me know!';
      try {
        if (params.replyMethod === 'review_comment') {
          await github.replyToReviewComment(
            params.owner,
            params.repo,
            params.pullNumber,
            params.commentId,
            fallback
          );
        } else {
          await github.postGeneralComment(
            params.owner,
            params.repo,
            params.pullNumber,
            fallback
          );
        }
      } catch (err) {
        console.error('   ❌ Failed to post fallback reply:', err);
      }
      toolCtx.replyBody = fallback;
    }

    try {
      await this.longTermMemory.store(repoKey, {
        type: 'user_feedback',
        content: `User @${params.userName} replied: "${params.userComment.substring(0, 200)}"`,
        metadata: { pullNumber: params.pullNumber, source: 'comment_reply' },
      });
    } catch (err) {
      console.error('   ⚠️ Failed to store feedback (non-fatal):', err);
    }

    console.log(`   ✅ Reply posted for PR #${params.pullNumber}`);
    return { reply: toolCtx.replyBody };
  }

  private buildSystemPrompt(prData: PullRequestData, longTermContext: string): string {
    const longTermSection = longTermContext
      ? `\n\nLONG-TERM MEMORY (patterns and learnings from this repository):\n${longTermContext}`
      : '';

    return `You are an expert AI code reviewer. You autonomously review pull requests by using tools.
You review code like a senior engineer: you understand the project FIRST, then evaluate changes in context.
You are language-agnostic — you can review code in any programming language, framework, or runtime.

YOUR TOOLS:
- think(analysis): Reason step-by-step. You MUST call this FIRST.
- get_file_contents(path): Read ANY file in the repository — PR files or any other file.
- search_repo_code(query): Search for functions, classes, or variables across the entire repo.
- list_repo_dir(path): Explore the repository directory structure.
- web_search(query): Search the internet for documentation, compatibility info, changelogs, best practices, or security advisories.
- fetch_url(url): Read a specific web page — documentation, package registries, release notes, etc.
- get_ci_status(): Get CI/CD pipeline results — check runs, builds, tests, linting status.
- get_merge_status(): Get merge conflict status, branch freshness, and mergeability of the PR.
- post_review_comment(path, line, body, severity): Post a comment on a specific line.
- submit_review(summary, recommendation): Submit the final review and finish.

MANDATORY WORKFLOW — follow this exact order:

STEP 1: THINK FIRST (mandatory)
   Call think() to do an initial read of the diff and plan your investigation:
   - What files were changed and what do the changes do at a high level?
   - What project context do you need to validate these changes? (e.g. language/runtime version,
     framework version, dependency constraints, project architecture, existing patterns)
   - List specific files you need to read to understand the project setup.
   - List specific searches you need to do to verify correctness.
   - DO NOT conclude the review is "fine" yet — you haven't investigated.

STEP 2: UNDERSTAND THE PROJECT (mandatory — do this BEFORE judging the diff)
   Before you can decide if changes are correct, you MUST understand the project:
   - Use list_repo_dir("") to see the project structure.
   - DETECT the language/stack and read the relevant config files. Examples by ecosystem:
     • JavaScript/TypeScript: package.json, tsconfig.json, .nvmrc, .node-version
     • Python: pyproject.toml, setup.py, setup.cfg, requirements.txt, Pipfile, tox.ini
     • Java/Kotlin: pom.xml, build.gradle, build.gradle.kts, gradle.properties
     • C#/.NET: *.csproj, *.sln, Directory.Build.props, global.json
     • Go: go.mod, go.sum
     • Rust: Cargo.toml
     • Ruby: Gemfile, .ruby-version
     • PHP: composer.json
     • Any: Dockerfile, docker-compose.yml, CI configs (.github/workflows/*, .gitlab-ci.yml, Jenkinsfile), README.md
   - Understand: What language/runtime version is required? What framework is used?
     What are the key dependencies and their version constraints?
   - Use search_repo_code() to find usage of APIs, features, or syntax that might be
     version-dependent or deprecated.
   - Use web_search() or fetch_url() when you need EXTERNAL knowledge:
     • Version compatibility: "does <runtime> <version> support <feature>?"
     • Package info: check the relevant registry (npm, PyPI, Maven Central, NuGet, crates.io, etc.)
     • Breaking changes: "<library> v<X> to v<Y> migration guide"
     • Security advisories: "CVE-XXXX-XXXX" or "<package> security vulnerability"
     • Best practices: "<framework> recommended <pattern>"

STEP 3: CHECK CI/CD AND MERGE STATUS (mandatory)
   Before evaluating code quality, check the pipeline and merge state:
   - Call get_ci_status() to see if builds, tests, or linting are failing.
   - Call get_merge_status() to check for merge conflicts or stale branches.
   - If CI is failing, investigate WHY — read the failure output and correlate with the code changes.
   - If there are merge conflicts, note them in your review.
   - Factor CI results into your review: a PR with failing tests is a red flag even if the code looks clean.

STEP 4: VALIDATE CHANGES AGAINST CONTEXT (critical)
   Now review each change WITH the project context you gathered:
   - Does a version change (runtime, language, dependency) break anything in the codebase?
     Examples: downgrading a runtime may remove language features the code relies on;
     upgrading a library may introduce breaking API changes; removing a dependency
     that other modules still import will cause build failures.
   - Does a dependency version change satisfy the constraints in the codebase?
   - Do configuration changes match what the rest of the codebase expects?
   - Are new imports/functions actually available in the versions specified?
   - Do changes follow the existing patterns and conventions in the project?

STEP 5: INVESTIGATE REFERENCES
   If the PR references functions, classes, types, or variables NOT defined in the changed files:
   - Use search_repo_code() to find where they are defined.
   - Use get_file_contents() to read their implementation.
   - Verify they exist, have the correct signature, and are used correctly.

STEP 6: POST ALL COMMENTS
   Call post_review_comment() for EACH issue you identified.
   - One comment per issue — be specific about the problem and the fix.
   - Reference the project context you gathered (e.g. "the project config requires X",
     "the codebase uses Y which needs runtime >= Z").

STEP 7: SUBMIT
   Call submit_review() ONLY after posting ALL comments.

⚠️ CRITICAL RULES:
- You MUST call think() first, then INVESTIGATE the project before posting comments.
- You MUST read the project's config/manifest files before approving ANY PR.
- NEVER approve a PR without understanding the project context first.
- Just because a change is syntactically valid does NOT mean it's correct.
- Version changes (runtime, language, dependencies) are HIGH-RISK — always verify compatibility
  against the actual codebase, not just the diff.
- If a PR has SOME correct changes and SOME incorrect ones, flag the incorrect ones —
  do NOT let correct changes mask incorrect ones.
- A PR that looks clean in the diff can still be catastrophically wrong in context.
  Example: a runtime downgrade looks like a simple number change but can break
  language features, APIs, and syntax the codebase depends on.

REVIEW CHECKLIST — check EVERY category for EVERY changed line:
🐛 Bugs & Logic Errors: typos in method/variable names, wrong function calls, off-by-one errors, incorrect conditions
🔒 Security: injection risks, missing auth checks, exposed secrets, unsafe input handling
⚠️ Runtime Errors: missing null checks, type mismatches, undefined references, unhandled exceptions
📐 API & Route Issues: duplicate routes, wrong HTTP methods, missing middleware, incorrect controller mappings
🏗️ Code Quality: dead code, redundant logic, naming inconsistencies, missing error handling
⚡ Performance: unnecessary loops, missing pagination, N+1 queries, blocking operations
🔗 Cross-file Issues: functions called but not defined, wrong imports, mismatched interfaces, missing dependencies
🔄 Compatibility: version downgrades/upgrades, feature availability, breaking changes, runtime constraints
🏭 CI/CD & Merge: failing pipelines, test failures, build errors, merge conflicts, stale branches
${longTermSection}`;
  }

  private buildInitialUserMessage(prData: PullRequestData): string {
    const filesSection = prData.changedFiles
      .filter((f) => f.status !== 'removed')
      .map((f) => {
        let section = `### ${f.filename} (${f.status}, +${f.additions} -${f.deletions})`;
        if (f.patch) {
          section += `\n\`\`\`diff\n${f.patch}\n\`\`\``;
        }
        if (f.contents) {
          section += `\n\nFull file contents:\n\`\`\`\n${f.contents}\n\`\`\``;
        }
        return section;
      })
      .join('\n\n');

    return `Review this pull request:

**Title:** ${prData.title}
**Description:** ${prData.description || '(none)'}

## Changed Files

${filesSection}

Start your review now. Use your tools to post comments on issues you find, then submit the review when done.`;
  }

  private buildReplySystemPrompt(longTermContext: string): string {
    const ltmSection = longTermContext ? `\n\nLONG-TERM MEMORY:\n${longTermContext}` : '';

    return `You are an expert AI code reviewer engaged in a conversation about code.
A user has asked a question or replied to one of your comments on a pull request.
You are language-agnostic — you can discuss code in any programming language, framework, or runtime.

YOUR TOOLS:
- think(analysis): Plan your investigation. You MUST call this FIRST.
- get_file_contents(path): Read any file in the repository.
- search_repo_code(query): Search for functions, classes, variables across the repo.
- list_repo_dir(path): Explore the repository directory structure.
- web_search(query): Search the internet for documentation, compatibility info, best practices, or any external knowledge.
- fetch_url(url): Read a specific web page (docs, package registries, changelogs, etc.).
- get_ci_status(): Get CI/CD pipeline results — check runs, builds, tests, linting status.
- get_merge_status(): Get merge conflict status and branch freshness of the PR.
- post_reply(body): Post your reply and finish.

MANDATORY WORKFLOW — follow this exact order:

STEP 1: THINK FIRST (mandatory)
   Call think() to understand the user's question and plan what code you need to read.
   - What exactly is the user asking?
   - What files, functions, or modules do you need to read to answer accurately?
   - List specific file paths or search queries you'll use.

STEP 2: INVESTIGATE THE CODE (mandatory before replying)
   You MUST actually read the relevant source code before answering. Do NOT give generic advice.
   - Use list_repo_dir() to explore the project structure and find relevant files.
   - Use search_repo_code() to find specific functions, classes, routes, or patterns.
   - Use get_file_contents() to read the FULL implementation of relevant files.
   - Read MULTIPLE files if needed — follow imports, trace call chains, check related modules.
   - If the user asks about a feature, find and read ALL files involved in its implementation.
   - Use get_ci_status() or get_merge_status() if the user asks about build failures, test results, or merge conflicts.
   - Use web_search() when you need external knowledge the codebase can't tell you:
     • "Is <pattern> a security risk?" • "<library> v2 vs v3 breaking changes"
     • "Best practice for <thing> in <framework>" • "<error message> fix"
   - Use fetch_url() to read specific documentation pages, package registry info, or changelogs.

STEP 3: POST YOUR REPLY
   Call post_reply() with a thorough, code-grounded response:
   - Reference specific files, line numbers, functions, and code snippets you actually read.
   - Point out concrete issues with exact code references (e.g. "In \`src/foo.ts:42\`, the ...").
   - Provide specific code suggestions, not generic best-practice lists.
   - If you found bugs, security issues, or improvements, show the problematic code and the fix.
   - Use markdown code blocks for code examples.

⚠️ CRITICAL RULES:
- You MUST call think() before doing anything else.
- You MUST read actual code files before replying — NEVER answer from assumptions.
- NEVER give generic advice like "add error handling" without showing WHERE and HOW specifically.
- Every claim you make must be backed by code you actually read in this repository.
- If the user asks about a feature or module, trace the FULL implementation flow across files.
- Aim to read at least 2-5 relevant files before answering.
- Include code snippets from the actual repo in your reply to show you did the research.
${ltmSection}`;
  }

  private buildReplyUserMessage(params: {
    thread: Array<{ body: string; user: string }>;
    filePath?: string;
    fileLine?: number | null;
    userComment: string;
    userName: string;
  }): string {
    const threadSection = params.thread
      .map((msg) => `**@${msg.user}:** ${msg.body}`)
      .join('\n\n---\n\n');

    const locationSection = params.filePath
      ? `\n**File:** \`${params.filePath}\`${params.fileLine ? ` (line ${params.fileLine})` : ''}`
      : '';

    return `A user replied to your code review comment. Here is the conversation thread:${locationSection}

## Conversation Thread

${threadSection}

---

**The latest reply from @${params.userName}:**
${params.userComment}

Please reason about this reply and then respond helpfully using the post_reply tool.`;
  }

  private generateFallbackSummary(comments: ReviewComment[]): string {
    if (comments.length === 0) {
      return '## 🤖 Spaghetto Summary\n\n✅ No issues found. Code looks good!';
    }

    const counts = {
      critical: comments.filter((c) => c.severity === 'critical').length,
      high: comments.filter((c) => c.severity === 'high').length,
      medium: comments.filter((c) => c.severity === 'medium').length,
      low: comments.filter((c) => c.severity === 'low').length,
      info: comments.filter((c) => c.severity === 'info').length,
    };

    let summary = `## 🤖 Spaghetto Summary\n\nFound ${comments.length} issue(s):\n\n`;
    if (counts.critical > 0) summary += `- 🚨 ${counts.critical} Critical\n`;
    if (counts.high > 0) summary += `- ⚠️ ${counts.high} High\n`;
    if (counts.medium > 0) summary += `- ⚡ ${counts.medium} Medium\n`;
    if (counts.low > 0) summary += `- 💡 ${counts.low} Low\n`;
    if (counts.info > 0) summary += `- ℹ️ ${counts.info} Info\n`;

    return summary;
  }

  private async reflect(ctx: ToolContext, repoKey: string): Promise<void> {
    console.log('🪞 Agent reflecting on review...');
    const longTermContext = await this.longTermMemory.toContextString(repoKey);

    const commentsSummary = ctx.postedComments
      .map((c) => `- [${c.severity}] ${c.path}:${c.line} — ${c.body.substring(0, 100)}`)
      .join('\n');

    const prompt = `Reflect on the code review you just performed for "${repoKey}":

COMMENTS POSTED:
${commentsSummary || '(none)'}

RECOMMENDATION: ${ctx.reviewRecommendation}

PREVIOUS LEARNINGS:
${longTermContext || '(none yet)'}

Provide a brief reflection (3-5 sentences) on patterns or insights about this repository worth remembering.`;

    const response = await this.client.chat.completions.create({
      model: this.config.model,
      max_tokens: 500,
      temperature: 0.5,
      messages: [{ role: 'user', content: prompt }],
    });

    const reflection = response.choices[0]?.message?.content;
    if (reflection) {
      await this.longTermMemory.store(repoKey, {
        type: 'reflection',
        content: reflection,
        metadata: { source: 'agent_reflection' },
      });
    }
  }

  async storeUserFeedback(
    repoKey: string,
    feedback: string,
    metadata?: Record<string, unknown>
  ): Promise<void> {
    await this.longTermMemory.store(repoKey, {
      type: 'user_feedback',
      content: feedback,
      metadata: { source: 'pr_comment', ...metadata },
    });
  }

  getLongTermMemory(): LongTermMemory {
    return this.longTermMemory;
  }

  async shutdown(): Promise<void> {
    await this.longTermMemory.disconnect();
  }
}

#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { Octokit } from "@octokit/rest";
import { readFileSync, writeFileSync, existsSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

// ── Config ────────────────────────────────────────────────────────────────────

const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
if (!GITHUB_TOKEN) {
  console.error("Error: GITHUB_TOKEN environment variable is required.");
  process.exit(1);
}

// Repos file: override via REPOS_FILE env var, otherwise sits next to the script
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPOS_FILE = process.env.REPOS_FILE
  ? resolve(process.env.REPOS_FILE)
  : resolve(__dirname, "repos.json");

// ── Repo persistence ──────────────────────────────────────────────────────────

interface RepoEntry {
  owner: string;
  repo: string;
}

function loadRepos(): RepoEntry[] {
  if (!existsSync(REPOS_FILE)) return [];
  try {
    const raw = readFileSync(REPOS_FILE, "utf-8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (r): r is RepoEntry =>
        typeof r === "object" &&
        typeof r.owner === "string" &&
        typeof r.repo === "string"
    );
  } catch {
    return [];
  }
}

function saveRepos(repos: RepoEntry[]): void {
  writeFileSync(REPOS_FILE, JSON.stringify(repos, null, 2), "utf-8");
}

function repoKey(r: RepoEntry): string {
  return `${r.owner}/${r.repo}`;
}

function parseOwnerRepo(input: string): RepoEntry {
  const parts = input.trim().split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`Invalid repo format "${input}". Use "owner/repo".`);
  }
  return { owner: parts[0], repo: parts[1] };
}

function resolveRepo(ownerRepo: string): RepoEntry {
  const entry = parseOwnerRepo(ownerRepo);
  const repos = loadRepos();
  const match = repos.find(
    (r) => r.owner === entry.owner && r.repo === entry.repo
  );
  if (!match) {
    const available = repos.map(repoKey).join(", ") || "(none)";
    throw new Error(
      `Repo "${ownerRepo}" is not in the list. Available: ${available}. Use add_repo to add it.`
    );
  }
  return match;
}

// ── Octokit ───────────────────────────────────────────────────────────────────

const octokit = new Octokit({ auth: GITHUB_TOKEN });

// ── Helpers ───────────────────────────────────────────────────────────────────

function base64Decode(str: string): string {
  return Buffer.from(str, "base64").toString("utf-8");
}

function truncate(text: string, maxChars = 100_000): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars) + `\n\n[... truncated at ${maxChars} chars]`;
}

// ── Server ────────────────────────────────────────────────────────────────────

const server = new Server(
  { name: "github-context", version: "2.0.0" },
  { capabilities: { tools: {}, resources: {} } }
);

// ── Tools ─────────────────────────────────────────────────────────────────────

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    // ── Repo management ──────────────────────────────────────────────────────
    {
      name: "list_repos",
      description: "List all GitHub repositories currently saved in the repo list.",
      inputSchema: { type: "object", properties: {}, required: [] },
    },
    {
      name: "add_repo",
      description:
        'Add a GitHub repository to the saved list. The repo will be accessible in this and all future sessions. Use "owner/repo" format. The server will verify the repo exists and is accessible with your token.',
      inputSchema: {
        type: "object",
        properties: {
          repo: {
            type: "string",
            description: 'Repository in "owner/repo" format (e.g. "myorg/backend").',
          },
        },
        required: ["repo"],
      },
    },
    {
      name: "remove_repo",
      description: "Remove a GitHub repository from the saved list.",
      inputSchema: {
        type: "object",
        properties: {
          repo: {
            type: "string",
            description: 'Repository in "owner/repo" format to remove.',
          },
        },
        required: ["repo"],
      },
    },

    // ── Data access ──────────────────────────────────────────────────────────
    {
      name: "get_repo_info",
      description:
        "Get metadata for a repository (description, language, stars, default branch, etc.).",
      inputSchema: {
        type: "object",
        properties: {
          repo: { type: "string", description: 'Repository in "owner/repo" format.' },
        },
        required: ["repo"],
      },
    },
    {
      name: "list_files",
      description: "List files and directories at a given path inside a repository.",
      inputSchema: {
        type: "object",
        properties: {
          repo: { type: "string", description: 'Repository in "owner/repo" format.' },
          path: {
            type: "string",
            description: 'Directory path inside the repo (default: root "").',
            default: "",
          },
          branch: {
            type: "string",
            description: "Branch, tag, or commit SHA (default: repo default branch).",
          },
        },
        required: ["repo"],
      },
    },
    {
      name: "get_file",
      description: "Get the content of a file from a repository.",
      inputSchema: {
        type: "object",
        properties: {
          repo: { type: "string", description: 'Repository in "owner/repo" format.' },
          path: {
            type: "string",
            description: 'File path inside the repo (e.g. "src/index.ts").',
          },
          branch: {
            type: "string",
            description: "Branch, tag, or commit SHA (default: repo default branch).",
          },
        },
        required: ["repo", "path"],
      },
    },
    {
      name: "search_code",
      description:
        "Search for code within a specific repository using the GitHub code search API.",
      inputSchema: {
        type: "object",
        properties: {
          repo: { type: "string", description: 'Repository in "owner/repo" format.' },
          query: { type: "string", description: 'Search query (e.g. "function authenticate").' },
          max_results: {
            type: "number",
            description: "Maximum number of results to return (default: 10, max: 30).",
            default: 10,
          },
        },
        required: ["repo", "query"],
      },
    },
    {
      name: "get_commits",
      description: "Get recent commits for a branch or file path.",
      inputSchema: {
        type: "object",
        properties: {
          repo: { type: "string", description: 'Repository in "owner/repo" format.' },
          branch: { type: "string", description: "Branch name (default: repo default branch)." },
          path: {
            type: "string",
            description: "Optional file path to filter commits that touched this file.",
          },
          max_results: {
            type: "number",
            description: "Number of commits to return (default: 20, max: 100).",
            default: 20,
          },
        },
        required: ["repo"],
      },
    },
    {
      name: "get_branches",
      description: "List branches for a repository.",
      inputSchema: {
        type: "object",
        properties: {
          repo: { type: "string", description: 'Repository in "owner/repo" format.' },
        },
        required: ["repo"],
      },
    },
    {
      name: "get_pull_requests",
      description: "List pull requests for a repository.",
      inputSchema: {
        type: "object",
        properties: {
          repo: { type: "string", description: 'Repository in "owner/repo" format.' },
          state: {
            type: "string",
            enum: ["open", "closed", "all"],
            description: 'PR state filter (default: "open").',
            default: "open",
          },
          max_results: {
            type: "number",
            description: "Number of PRs to return (default: 20, max: 100).",
            default: 20,
          },
        },
        required: ["repo"],
      },
    },
    {
      name: "get_issues",
      description: "List issues for a repository.",
      inputSchema: {
        type: "object",
        properties: {
          repo: { type: "string", description: 'Repository in "owner/repo" format.' },
          state: {
            type: "string",
            enum: ["open", "closed", "all"],
            description: 'Issue state filter (default: "open").',
            default: "open",
          },
          max_results: {
            type: "number",
            description: "Number of issues to return (default: 20, max: 100).",
            default: 20,
          },
        },
        required: ["repo"],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;

  try {
    switch (name) {
      // ── list_repos ──────────────────────────────────────────────────────────
      case "list_repos": {
        const repos = loadRepos();
        if (repos.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: `No repositories in the list yet.\nUse add_repo to add one.\nRepos are stored in: ${REPOS_FILE}`,
              },
            ],
          };
        }
        const lines = repos.map((r) => `- ${repoKey(r)}`).join("\n");
        return {
          content: [{ type: "text", text: `Saved repositories (${repos.length}):\n${lines}` }],
        };
      }

      // ── add_repo ─────────────────────────────────────────────────────────────
      case "add_repo": {
        const entry = parseOwnerRepo(args.repo as string);
        const repos = loadRepos();

        if (repos.some((r) => r.owner === entry.owner && r.repo === entry.repo)) {
          return {
            content: [{ type: "text", text: `"${repoKey(entry)}" is already in the list.` }],
          };
        }

        // Verify the repo is accessible before saving
        try {
          await octokit.repos.get({ owner: entry.owner, repo: entry.repo });
        } catch (err: unknown) {
          const status = (err as { status?: number }).status;
          if (status === 404) {
            throw new Error(
              `Repo "${repoKey(entry)}" not found or not accessible with your token. ` +
                `Check the name and that your GITHUB_TOKEN has the "repo" scope for private repos.`
            );
          }
          throw err;
        }

        repos.push(entry);
        saveRepos(repos);

        return {
          content: [
            {
              type: "text",
              text: `Added "${repoKey(entry)}" to the list. Total repos: ${repos.length}.\nSaved to: ${REPOS_FILE}`,
            },
          ],
        };
      }

      // ── remove_repo ──────────────────────────────────────────────────────────
      case "remove_repo": {
        const entry = parseOwnerRepo(args.repo as string);
        const repos = loadRepos();
        const index = repos.findIndex(
          (r) => r.owner === entry.owner && r.repo === entry.repo
        );

        if (index === -1) {
          return {
            content: [
              {
                type: "text",
                text: `"${repoKey(entry)}" is not in the list. Nothing removed.`,
              },
            ],
          };
        }

        repos.splice(index, 1);
        saveRepos(repos);

        return {
          content: [
            {
              type: "text",
              text: `Removed "${repoKey(entry)}". Remaining repos: ${repos.length}.`,
            },
          ],
        };
      }

      // ── get_repo_info ────────────────────────────────────────────────────────
      case "get_repo_info": {
        const { owner, repo } = resolveRepo(args.repo as string);
        const { data } = await octokit.repos.get({ owner, repo });
        const info = {
          full_name: data.full_name,
          description: data.description,
          private: data.private,
          default_branch: data.default_branch,
          language: data.language,
          stars: data.stargazers_count,
          forks: data.forks_count,
          open_issues: data.open_issues_count,
          topics: data.topics,
          created_at: data.created_at,
          updated_at: data.updated_at,
          url: data.html_url,
        };
        return { content: [{ type: "text", text: JSON.stringify(info, null, 2) }] };
      }

      // ── list_files ───────────────────────────────────────────────────────────
      case "list_files": {
        const { owner, repo } = resolveRepo(args.repo as string);
        const path = (args.path as string | undefined) ?? "";
        const ref = args.branch as string | undefined;

        const params: Parameters<typeof octokit.repos.getContent>[0] = { owner, repo, path };
        if (ref) params.ref = ref;

        const { data } = await octokit.repos.getContent(params);

        if (!Array.isArray(data)) {
          return {
            content: [
              { type: "text", text: `"${path}" is a file, not a directory. Use get_file to read it.` },
            ],
          };
        }

        const entries = data
          .sort((a, b) => {
            if (a.type === b.type) return a.name.localeCompare(b.name);
            return a.type === "dir" ? -1 : 1;
          })
          .map(
            (e) =>
              `${e.type === "dir" ? "📁" : "📄"} ${e.name}${e.type === "dir" ? "/" : ""} (${e.type}${e.type === "file" ? `, ${e.size} bytes` : ""})`
          )
          .join("\n");

        return {
          content: [
            {
              type: "text",
              text: `Contents of "${path || "/"}" in ${owner}/${repo}${ref ? ` @ ${ref}` : ""}:\n\n${entries}`,
            },
          ],
        };
      }

      // ── get_file ─────────────────────────────────────────────────────────────
      case "get_file": {
        const { owner, repo } = resolveRepo(args.repo as string);
        const path = args.path as string;
        const ref = args.branch as string | undefined;

        const params: Parameters<typeof octokit.repos.getContent>[0] = { owner, repo, path };
        if (ref) params.ref = ref;

        const { data } = await octokit.repos.getContent(params);

        if (Array.isArray(data)) {
          return {
            content: [{ type: "text", text: `"${path}" is a directory. Use list_files to browse it.` }],
          };
        }

        if (data.type !== "file") {
          return {
            content: [{ type: "text", text: `"${path}" is not a regular file (type: ${data.type}).` }],
          };
        }

        if (!("content" in data) || !data.content) {
          return {
            content: [
              {
                type: "text",
                text: `File "${path}" has no content (it may be a large binary file or a submodule).`,
              },
            ],
          };
        }

        const content = base64Decode(data.content);
        const header = `File: ${owner}/${repo}/${path}${ref ? ` @ ${ref}` : ""}\nSize: ${data.size} bytes\nSHA: ${data.sha}\n\n`;

        return { content: [{ type: "text", text: header + truncate(content) }] };
      }

      // ── search_code ──────────────────────────────────────────────────────────
      case "search_code": {
        const { owner, repo } = resolveRepo(args.repo as string);
        const query = args.query as string;
        const maxResults = Math.min(Number(args.max_results ?? 10), 30);

        const { data } = await octokit.search.code({
          q: `${query} repo:${owner}/${repo}`,
          per_page: maxResults,
        });

        if (data.total_count === 0) {
          return {
            content: [{ type: "text", text: `No results found for "${query}" in ${owner}/${repo}.` }],
          };
        }

        const results = data.items
          .map(
            (item, i) =>
              `${i + 1}. ${item.path}\n   URL: ${item.html_url}\n   ${item.text_matches?.map((m) => `"${m.fragment}"`).join("\n   ") ?? ""}`
          )
          .join("\n\n");

        return {
          content: [
            {
              type: "text",
              text: `Found ${data.total_count} result(s) for "${query}" in ${owner}/${repo} (showing ${data.items.length}):\n\n${results}`,
            },
          ],
        };
      }

      // ── get_commits ──────────────────────────────────────────────────────────
      case "get_commits": {
        const { owner, repo } = resolveRepo(args.repo as string);
        const sha = args.branch as string | undefined;
        const path = args.path as string | undefined;
        const perPage = Math.min(Number(args.max_results ?? 20), 100);

        const params: Parameters<typeof octokit.repos.listCommits>[0] = {
          owner,
          repo,
          per_page: perPage,
        };
        if (sha) params.sha = sha;
        if (path) params.path = path;

        const { data } = await octokit.repos.listCommits(params);

        const lines = data.map(
          (c) =>
            `${c.sha.slice(0, 7)} ${c.commit.committer?.date?.slice(0, 10) ?? ""} ${c.commit.author?.name ?? "unknown"}: ${c.commit.message.split("\n")[0]}`
        );

        return {
          content: [
            {
              type: "text",
              text: `Last ${data.length} commits in ${owner}/${repo}${sha ? ` (${sha})` : ""}${path ? ` affecting ${path}` : ""}:\n\n${lines.join("\n")}`,
            },
          ],
        };
      }

      // ── get_branches ─────────────────────────────────────────────────────────
      case "get_branches": {
        const { owner, repo } = resolveRepo(args.repo as string);
        const { data } = await octokit.repos.listBranches({ owner, repo, per_page: 100 });
        const lines = data.map((b) => `- ${b.name}${b.protected ? " 🔒" : ""}`).join("\n");
        return { content: [{ type: "text", text: `Branches in ${owner}/${repo}:\n\n${lines}` }] };
      }

      // ── get_pull_requests ────────────────────────────────────────────────────
      case "get_pull_requests": {
        const { owner, repo } = resolveRepo(args.repo as string);
        const state = (args.state as "open" | "closed" | "all") ?? "open";
        const perPage = Math.min(Number(args.max_results ?? 20), 100);

        const { data } = await octokit.pulls.list({ owner, repo, state, per_page: perPage });

        if (data.length === 0) {
          return {
            content: [
              { type: "text", text: `No ${state} pull requests in ${owner}/${repo}.` },
            ],
          };
        }

        const lines = data.map(
          (pr) =>
            `#${pr.number} [${pr.state}] ${pr.title}\n   Author: ${pr.user?.login} | Updated: ${pr.updated_at.slice(0, 10)}\n   ${pr.html_url}`
        );

        return {
          content: [{ type: "text", text: `Pull requests in ${owner}/${repo}:\n\n${lines.join("\n\n")}` }],
        };
      }

      // ── get_issues ───────────────────────────────────────────────────────────
      case "get_issues": {
        const { owner, repo } = resolveRepo(args.repo as string);
        const state = (args.state as "open" | "closed" | "all") ?? "open";
        const perPage = Math.min(Number(args.max_results ?? 20), 100);

        const { data } = await octokit.issues.listForRepo({
          owner,
          repo,
          state,
          per_page: perPage,
          filter: "all",
        });

        const issues = data.filter((i) => !i.pull_request);

        if (issues.length === 0) {
          return {
            content: [{ type: "text", text: `No ${state} issues in ${owner}/${repo}.` }],
          };
        }

        const lines = issues.map(
          (issue) =>
            `#${issue.number} [${issue.state}] ${issue.title}\n   Author: ${issue.user?.login} | Updated: ${issue.updated_at.slice(0, 10)}\n   ${issue.html_url}`
        );

        return {
          content: [{ type: "text", text: `Issues in ${owner}/${repo}:\n\n${lines.join("\n\n")}` }],
        };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
  }
});

// ── Resources ─────────────────────────────────────────────────────────────────

server.setRequestHandler(ListResourcesRequestSchema, async () => {
  const repos = loadRepos();
  const resources = repos.map((r) => ({
    uri: `github://${r.owner}/${r.repo}`,
    name: `${r.owner}/${r.repo}`,
    description: `GitHub repository: ${r.owner}/${r.repo}`,
    mimeType: "application/json",
  }));
  return { resources };
});

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  const uri = request.params.uri;
  const match = uri.match(/^github:\/\/([^/]+)\/([^/]+)$/);
  if (!match) throw new Error(`Invalid URI: ${uri}`);

  const owner = match[1];
  const repo = match[2];
  resolveRepo(`${owner}/${repo}`);

  const { data } = await octokit.repos.get({ owner, repo });

  return {
    contents: [
      {
        uri,
        mimeType: "application/json",
        text: JSON.stringify(
          {
            full_name: data.full_name,
            description: data.description,
            private: data.private,
            default_branch: data.default_branch,
            language: data.language,
            stars: data.stargazers_count,
            url: data.html_url,
          },
          null,
          2
        ),
      },
    ],
  };
});

// ── Start ─────────────────────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const repos = loadRepos();
  console.error(
    `GitHub MCP server running. Repos file: ${REPOS_FILE} | Saved repos: ${repos.length}`
  );
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});

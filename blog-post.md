# Building a Dependency Analyzer MCP Server in TypeScript: A Deep Dive

*A hands-on journey through MCP's three primitives: Tools, Resources, and Prompts*

---

## Introduction

If you've been following the AI tooling space, you've probably heard of MCP (Model Context Protocol) — Anthropic's open standard for connecting AI assistants to external data and capabilities. But most tutorials stop at "hello world" examples. 

In this post, I'm building something practical: a **Dependency Analyzer MCP Server** that exposes npm security audits and outdated package checks to Claude. Along the way, I'll share the gotchas, the "aha" moments, and what the docs don't tell you.

**Source code:** [github.com/bgorkem/mcp-dependency-analyzer](https://github.com/bgorkem/mcp-dependency-analyzer)

**What we're building:**
- **Tools**: `check-outdated` and `security-audit` — actions Claude can invoke
- **Resources**: Expose `package.json` as readable data
- **Prompts**: Reusable templates for security reviews and upgrade planning

**Prerequisites:**
- Node.js 18+ 
- TypeScript basics
- A project with a `package.json` to analyze

---

## Step 1: Project Setup

```bash
npm init -y
npm install @modelcontextprotocol/sdk zod
npm install -D typescript @types/node

```

- @modelcontextprotocol/sdk — the official MCP SDK (handles the protocol, transports, etc.)
- zod — used by the SDK for input validation on tools
- typescript + @types/node — dev tooling

Setup `tsconfig.json`
```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "Node16",
    "moduleResolution": "Node16",
    "outDir": "./dist",
    "rootDir": "./src",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true
  },
  "include": ["src/**/*"]
}
```
- module and moduleResolution should be "Node 16" which works with MCP SDK

Update your `package.json` with module type and scripts 

```json
{
  "type": "module",
  "scripts": {
    "build": "tsc",
    "start": "node dist/index.js"
  }
}
```
"type": "module" is essential — it tells Node to treat .js files as ES Modules. Without this, you'll hit ERR_REQUIRE_ESM errors at runtime.

Create an initial index.ts page in `src/index.ts` with just the imports for now

```typescript
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

```

On your command line run npx tsc --noEmit to verify everything compiles

Note the .js extensions on those imports — this is an ESM gotcha. TypeScript with Node16 module resolution requires you to write .js even though the source files are .ts. The compiler resolves them correctly.

---

## Step 2: Build the Server Skeleton

Before we add the three primitives, you need the server instance and the startup logic. Update `src/index.ts` to:

- Create the server — McpServer takes a name and version:

```typescript
const server = new McpServer({
  name: "dependency-analyzer",
  version: "1.0.0",
});
```

- Connect it to stdio transport and start — wrap it in an async main function:

```typescript
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Dependency Analyzer MCP server running on stdio");
}

main().catch(console.error);

```

Important notes: 

- **StdioServerTransport** — MCP servers communicate over stdin/stdout. This is how Claude Desktop (or any MCP client) talks to your server. The server reads JSON-RPC messages from stdin and writes responses to stdout.

- **console.error** for logging, not console.log — this is a common gotcha!. Since stdout is the protocol channel, anything you console.log will corrupt the JSON-RPC stream. Always use console.error for debug output.

---

## Step 3: Implementing Resources

Resources are data you expose for the AI to read — think of them as GET endpoints. The client can list them and read their contents. We'll expose `package.json` of a target project.

Add this between your server declaration and `main()` function:

```typescript
server.resource(
  "package-json",
  "file:///package.json",
  { description: "The project's package.json file" },
  async (uri) => {
    const content = await fs.readFile(
      `${PROJECT_DIR}/package.json`,
      "utf-8"
    );
    return {
      contents: [
        {
          uri: uri.href,
          text: content,
          mimeType: "application/json",
        },
      ],
    };
  }
);
```
And add this import at the top of the file:

```typescript
import fs from "node:fs/promises";
const PROJECT_DIR = process.argv[2] || process.cwd();
```

Key things to understand about `server.resource()`:

1. First arg ("package-json") — a human-readable name for the resource
1. Second arg ("file:///package.json") — the URI. Resources are identified by URIs. The file:// scheme is conventional for local files
1. Third arg — metadata object with a description
1. Fourth arg — the async handler that returns the content. It receives the parsed URI as a URL object (that's why we use uri.href)

The return shape matters: `contents` is an array of content items, each with uri, text (for text content), and optionally mimeType. This is how MCP standardizes data exchange — everything comes back as typed content blocks.

*Resources are pull-based. The client decides when to read them. This is different from tools (which are invoked by the AI) and prompts (which are selected by the user). This three-way distinction is the core mental model of MCP.*

---

## Step 4: Implementing Tools

Tools are actions the AI can invoke. Unlike resources (which the client pulls), tools are called by the model when it decides it needs them. We're building two: `check-outdated` and `security-audit`.

You'll need new imports and declarations at the top:

```typescript
import { z } from "zod";
import { exec } from "node:child_process";
import { promisify } from "node:util";

const execAsync = promisify(exec);
```

### 4a. `check-outdated` tool
After resource registration part add this code to register first tool

```typescript
server.tool(
  "check-outdated",
  "Check for outdated npm dependencies in the project",
  {
    path: z.string().optional().describe("Path to the project directory (defaults to current directory)"),
  },
  async ({ path }) => {
    const cwd = path || PROJECT_DIR;
    try {
      const { stdout } = await execAsync("npm outdated --json", { cwd });
      return {
        content: [{ type: "text" as const, text: stdout || "All dependencies are up to date!" }],
      };
    } catch (error: unknown) {
      const execError = error as { stdout?: string; stderr?: string };
      // npm outdated exits with code 1 when outdated packages exist — this is expected
      if (execError.stdout) {
        return {
          content: [{ type: "text" as const, text: execError.stdout }],
        };
      }
      return {
        content: [{ type: "text" as const, text: `Error: ${execError.stderr || "Unknown error"}` }],
        isError: true,
      };
    }
  }
);
```

### 4b. `security-outdated` tool

```typescript
server.tool(
  "security-audit",
  "Run npm audit to check for known vulnerabilities",
  {
    path: z.string().optional().describe("Path to the project directory (defaults to current directory)"),
  },
  async ({ path }) => {
    const cwd = path || PROJECT_DIR;
    try {
      const { stdout } = await execAsync("npm audit --json", { cwd });
      return {
        content: [{ type: "text" as const, text: stdout }],
      };
    } catch (error: unknown) {
      const execError = error as { stdout?: string; stderr?: string };
      // npm audit exits with non-zero when vulnerabilities are found — this is expected
      if (execError.stdout) {
        return {
          content: [{ type: "text" as const, text: execError.stdout }],
        };
      }
      return {
        content: [{ type: "text" as const, text: `Error: ${execError.stderr || "Unknown error"}` }],
        isError: true,
      };
    }
  }
);

```

- `server.tool()` signature: name, description, Zod schema for inputs, async handler. The SDK validates inputs against the Zod schema automatically — you never write manual validation.
- The Zod schema IS the input contract. The .describe() calls become the parameter descriptions the AI sees. This is how the model knows what to pass.
- `npm outdated` and npm audit both exit non-zero on "findings" — outdated packages or vulnerabilities aren't errors, they're results. That's why we catch the error and check for stdout. This is a real gotcha you'll want to highlight.
- `type: "text" as const` — TypeScript needs the const assertion here so it narrows the type to the literal "text" instead of string.
- `isError: true` — signals to the client that this is an error result, not normal output.

---

## Step 5: Implementing Prompts

Prompts are reusable templates that the user selects from the client UI. They're not called by the AI and not pulled automatically — the user picks them, the client expands them into messages, and those messages seed the conversation.

Add these after your tool registrations:

### 5a. `security-review` prompt

```typescript
server.prompt(
  "security-review",
  "Comprehensive security review of project dependencies",
  {
    path: z.string().optional().describe("Path to the project directory"),
  },
  async ({ path }) => {
    const cwd = path || PROJECT_DIR;
    const packageJson = await fs.readFile(`${cwd}/package.json`, "utf-8");
    return {
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: `Please review the security of this project's dependencies.\n\nHere is the package.json:\n${packageJson}\n\nPlease:\n1. Use the security-audit tool to check for known vulnerabilities\n2. Analyze the results and categorize by severity\n3. Suggest specific remediation steps for each issue`,
          },
        },
      ],
    };
  }
);

```

### 5b. `upgrade-plan` prompt

```typescript
server.prompt(
  "upgrade-plan",
  "Create a dependency upgrade plan",
  {
    path: z.string().optional().describe("Path to the project directory"),
  },
  async ({ path }) => {
    const cwd = path || PROJECT_DIR;
    const packageJson = await fs.readFile(`${cwd}/package.json`, "utf-8");
    return {
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: `Analyze this project's dependencies and create an upgrade plan.\n\nHere is the package.json:\n${packageJson}\n\nPlease:\n1. Use the check-outdated tool to find outdated packages\n2. Prioritize updates by: security patches first, then minor versions, then majors\n3. Flag any major version upgrades that might have breaking changes\n4. Suggest a safe upgrade order`,
          },
        },
      ],
    };
  }
);
 
```

- Prompts return messages, not raw text. Each message has a role ("user" or "assistant") and content. This is how prompts can set up multi-turn conversations — you could return a user message and a pre-filled assistant message.
- Prompts can take arguments — same Zod schema pattern as tools. The client UI collects these from the user before expanding the prompt.
- Prompts can reference tools by name in their text. The AI sees the expanded prompt and knows which tools are available, so it can follow the instructions to call security-audit or check-outdated.
- The mental model: Resources = data the client reads, Tools = actions the AI invokes, Prompts = workflows the user initiates. Three primitives, three actors (client, model, user).

---

## Step 6: Testing with MCP Inspector

MCP Inspector is a web-based debugging tool that lets you interact with your server without needing Claude Desktop. It connects to your server over stdio and gives you a UI to list resources, call tools, and expand prompts.

### Build and run the inspector

First, build your project:

```bash
npm run build
```
Then launch the inspector:

```bash
npx @modelcontextprotocol/inspector node dist/index.js
```

This starts a local web UI (usually at http://localhost:6274). Open it in your browser.


### What to test
Walk through each primitive in the inspector UI:

1. Resources tab — You should see package-json listed. Click it to read the contents. It should return your project's package.json.

2. Tools tab — You should see check-outdated and security-audit. Try calling each one with no arguments (empty path). They'll run against the current project directory.
- `check-outdated` should return JSON showing your SDK and zod versions vs latest
- `security-audit` should return the audit results
3. Prompts tab — You should see security-review and upgrade-plan. Expand them to see the generated messages with the embedded package.json content.

**Gotcha**

The inspector runs your server from wherever node is invoked. If check-outdated or security-audit fails with "no package.json found", it means process.cwd() isn't your project directory. You can fix this by passing the absolute path as the path argument in the inspector.

---

## Step 7: Connecting to Claude Desktop

Now let's wire this up to Claude Desktop so you can use it in real conversations.

### Build the project

```bash
npm run build
```

### Configure Claude Desktop

Open your Claude Desktop config file:

- **macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows**: `%APPDATA%\Claude\claude_desktop_config.json`

Add your server to the `mcpServers` object:

```json
{
  "mcpServers": {
    "dependency-analyzer": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-dependency-analyzer/dist/index.js",
               "/absolute/path/to/project-you-want-to-analyze"]
    }
  }
}
```

Replace both paths with real absolute paths on your machine. The `cwd` is important — it controls where `process.cwd()` resolves to, which is where the tools will look for `package.json` and run `npm` commands.

### Restart Claude Desktop

Fully quit and reopen Claude Desktop. It reads the config on startup.

### Verify it's connected

You should see a hammer icon (🔨) in the Claude Desktop input area. Click it and you should see your two tools listed: `check-outdated` and `security-audit`.

Try asking Claude:

> "Can you check if any of my dependencies are outdated?"

Claude should invoke the `check-outdated` tool and analyze the results for you.

### Gotchas

- **Absolute paths only** — relative paths in the config won't resolve correctly.
- **`cwd` matters** — without it, your server runs in an undefined directory and `npm outdated` / `npm audit` will fail to find `package.json`.
- **Restart required** — Claude Desktop does not hot-reload MCP config. Every config change requires a full restart.
- **Check logs** — if the server doesn't appear, check `~/Library/Logs/Claude/mcp*.log` (macOS) for error output. Remember, your `console.error` messages end up here.

---


# Building a Dependency Analyzer MCP Server in TypeScript

*A hands-on guide to MCP's three primitives — Tools, Resources, and Prompts — through a practical project.*

---

If you've been following the AI tooling space, you've probably heard of [MCP (Model Context Protocol)](https://modelcontextprotocol.io) — Anthropic's open standard for connecting AI assistants to external data and capabilities. But most tutorials stop at "hello world" examples.

In this post, we're building something real: a **Dependency Analyzer MCP Server** that gives Claude the ability to run npm security audits and check for outdated packages. Along the way, I'll share the gotchas, the "aha" moments, and what the docs don't tell you.

> **Source code:** [github.com/bgorkem/mcp-dependency-analyzer](https://github.com/bgorkem/mcp-dependency-analyzer)

### What we're building

| Primitive | What it does | Who triggers it |
|-----------|-------------|-----------------|
| **Resources** | Expose `package.json` as readable data | The client pulls it |
| **Tools** | `check-outdated` and `security-audit` | The AI invokes them |
| **Prompts** | Templates for security reviews & upgrade plans | The user selects them |

This three-way distinction — *client, model, user* — is the core mental model of MCP.

### Prerequisites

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

| Package | Purpose |
|---------|---------|
| `@modelcontextprotocol/sdk` | The official MCP SDK — protocol, transports, primitives |
| `zod` | Input validation for tools (the SDK uses it internally) |
| `typescript` + `@types/node` | Dev tooling |

Create `tsconfig.json`:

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

> **Why Node16?** The `module` and `moduleResolution` must be `"Node16"` — this is what the MCP SDK expects for native Node ESM. Don't use `"ESNext"` or `"bundler"` here.

Update `package.json` with the module type and scripts:

```json
{
  "type": "module",
  "scripts": {
    "build": "tsc",
    "start": "node dist/index.js"
  }
}
```

> **`"type": "module"`** is essential. Without it, Node treats `.js` files as CommonJS and you'll hit `ERR_REQUIRE_ESM` at runtime.

Create `src/index.ts` with just the imports:

```typescript
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
```

Verify everything compiles:

```bash
npx tsc --noEmit
```

> **ESM gotcha:** Note the `.js` extensions on those imports. TypeScript with Node16 resolution requires `.js` even though the source files are `.ts`. The compiler resolves them correctly — but it trips up everyone the first time.

---

## Step 2: The Server Skeleton

Before adding primitives, we need the server instance and startup logic:

```typescript
const server = new McpServer({
  name: "dependency-analyzer",
  version: "1.0.0",
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Dependency Analyzer MCP server running on stdio");
}

main().catch(console.error);
```

Two things worth noting:

- **StdioServerTransport** — MCP servers communicate over stdin/stdout. The server reads JSON-RPC messages from stdin and writes responses to stdout. This is how Claude Desktop (or any MCP client) talks to your server.

- **`console.error`, not `console.log`** — Since stdout *is* the protocol channel, anything you `console.log` will corrupt the JSON-RPC stream. Always use `console.error` for debug output. This one will bite you if you forget.

---

## Step 3: Implementing Resources

Resources are **data you expose for the AI to read** — think of them as GET endpoints. The client can list them and read their contents. We'll expose `package.json`.

First, add the imports and project directory resolution:

```typescript
import fs from "node:fs/promises";
const PROJECT_DIR = process.argv[2] || process.cwd();
```

Then register the resource (between server declaration and `main()`):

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

**Breaking down `server.resource()`:**

1. `"package-json"` — human-readable name
2. `"file:///package.json"` — the resource URI (the `file://` scheme is conventional for local files)
3. `{ description: ... }` — metadata for the client
4. `async (uri) => { ... }` — handler that returns content. It receives the parsed URI as a `URL` object (hence `uri.href`)

The return shape matters: `contents` is an array of content items, each with `uri`, `text`, and optionally `mimeType`. This is how MCP standardizes data exchange — everything comes back as typed content blocks.

> **Key insight:** Resources are *pull-based*. The client decides when to read them. This is fundamentally different from tools (invoked by the AI) and prompts (selected by the user).

---

## Step 4: Implementing Tools

Tools are **actions the AI can invoke**. Unlike resources (which the client pulls), tools are called by the model when it decides it needs them. We're building two.

Add the new imports:

```typescript
import { z } from "zod";
import { exec } from "node:child_process";
import { promisify } from "node:util";

const execAsync = promisify(exec);
```

### `check-outdated`

```typescript
server.tool(
  "check-outdated",
  "Check for outdated npm dependencies in the project",
  {
    path: z.string().optional().describe(
      "Path to the project directory (defaults to current directory)"
    ),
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

### `security-audit`

```typescript
server.tool(
  "security-audit",
  "Run npm audit to check for known vulnerabilities",
  {
    path: z.string().optional().describe(
      "Path to the project directory (defaults to current directory)"
    ),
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

**Key takeaways:**

- **The Zod schema IS the input contract.** The `.describe()` calls become the parameter descriptions the AI sees — this is how the model knows what to pass. The SDK validates inputs automatically.
- **`npm outdated` and `npm audit` both exit non-zero on findings.** Outdated packages or vulnerabilities aren't errors — they're results. That's why we catch the error and check for `stdout`. This is a real gotcha.
- **`type: "text" as const`** — TypeScript needs the const assertion to narrow the type to the literal `"text"` instead of `string`.
- **`isError: true`** — signals to the client that this is an error result, not normal output.

---

## Step 5: Implementing Prompts

Prompts are **reusable templates that the user selects** from the client UI. They're not called by the AI and not pulled automatically — the user picks them, the client expands them into messages, and those messages seed the conversation.

### `security-review`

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

### `upgrade-plan`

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

**Key takeaways:**

- **Prompts return `messages`, not raw text.** Each message has a `role` and `content`. You could return both a user message and a pre-filled assistant message to set up a multi-turn conversation.
- **Prompts can take arguments** — same Zod schema pattern as tools. The client UI collects these from the user before expanding the prompt.
- **Prompts can reference tools by name.** The AI sees the expanded prompt, knows which tools are available, and follows the instructions to call them.

---

## Step 6: Testing with MCP Inspector

[MCP Inspector](https://github.com/modelcontextprotocol/inspector) is a web-based debugging tool that lets you interact with your server without needing Claude Desktop.

Build and launch:

```bash
npm run build
npx @modelcontextprotocol/inspector node dist/index.js
```

Open `http://localhost:6274` and walk through each tab:

1. **Resources** — click `package-json` to read the contents
2. **Tools** — call `check-outdated` and `security-audit` with no arguments
3. **Prompts** — expand `security-review` and `upgrade-plan` to see the generated messages

> **Gotcha:** The inspector runs your server from wherever `node` is invoked. If tools fail with "no package.json found", pass the absolute path as the `path` argument.

---

## Step 7: Connecting to Claude Desktop

Build the project:

```bash
npm run build
```

Open your Claude Desktop config file:

- **macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows**: `%APPDATA%\Claude\claude_desktop_config.json`

Add your server:

```json
{
  "mcpServers": {
    "dependency-analyzer": {
      "command": "node",
      "args": [
        "/absolute/path/to/mcp-dependency-analyzer/dist/index.js",
        "/absolute/path/to/project-you-want-to-analyze"
      ]
    }
  }
}
```

The second argument is the project directory to analyze. Restart Claude Desktop (it doesn't hot-reload config), and you should see your tools available.

Try asking Claude: *"Can you check if any of my dependencies are outdated?"*

> **Gotchas:**
> - Use **absolute paths only** — relative paths won't resolve correctly
> - The **`cwd` config field is unreliable** for setting `process.cwd()` — that's why we pass the project path as a CLI argument instead
> - **Restart required** after every config change
> - **Check logs** at `~/Library/Logs/Claude/mcp*.log` (macOS) if the server doesn't appear

---

## Lessons Learned

1. **ESM imports need `.js` extensions** even in `.ts` files with Node16 resolution
2. **`console.error` not `console.log`** — stdout is the protocol channel
3. **`npm outdated` / `npm audit` exit non-zero on findings** — not actual errors, handle accordingly
4. **`type: "text" as const`** — TypeScript literal narrowing is required by the SDK types
5. **`"type": "module"`** in `package.json` is mandatory for ESM
6. **Use CLI arguments for paths**, not `cwd` config — it's more portable and reliable
7. **Three primitives, three actors** — Resources (client reads), Tools (AI invokes), Prompts (user selects)

---

## Wrapping Up

MCP's power comes from its simplicity: three primitives, a clean protocol, and a standard way for AI to interact with the outside world. This dependency analyzer is a small example, but the pattern scales — you could expose databases, APIs, file systems, or any external capability through the same interface.

The full source code is on [GitHub](https://github.com/bgorkem/mcp-dependency-analyzer). Clone it, point it at your own projects, and see what Claude finds.

---

*Have questions or want to share your own MCP experiments? Drop a comment below.*

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import fs from "node:fs/promises";
const PROJECT_DIR = process.argv[2] || process.cwd();

import { z } from "zod";
import { exec } from "node:child_process";
import { promisify } from "node:util";

const execAsync = promisify(exec);



const server = new McpServer({
  name: "dependency-analyzer",
  version: "1.0.0",
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Dependency Analyzer MCP server running on stdio");
}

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




main().catch(console.error);
import { houseviewHome } from "@houseview/core/paths";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createShim } from "./forward.js";

// stdout is the MCP channel: diagnostics go to stderr only.
if (process.env.HOUSEVIEW_HOME === "") {
	process.stderr.write("HOUSEVIEW_HOME 不能为空字符串\n");
	process.exit(1);
}
// Set-but-empty must fail closed, not fall back to the all-scopes main agent.
if (process.env.HOUSEVIEW_TOKEN === "") {
	process.stderr.write("HOUSEVIEW_TOKEN 不能为空字符串\n");
	process.exit(1);
}
const token = process.env.HOUSEVIEW_TOKEN;
const server = createShim({ home: houseviewHome(), token });
await server.connect(new StdioServerTransport());
const quit = (): void => process.exit(0);
server.onclose = quit;
process.stdin.on("end", quit);
process.on("SIGTERM", quit);

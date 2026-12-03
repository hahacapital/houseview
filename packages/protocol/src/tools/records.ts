import type { ToolSpec } from "./index.js";

/**
 * Write tools a token may carry: conclusion_record, research_append (plan 6
 * part F4). Late writes from an ended attempt are refused by token checks.
 */
export const RECORDS_TOOLS: readonly ToolSpec[] = [];

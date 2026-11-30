import { expect, test } from "bun:test";

import claude from "../mcp-channels/claude.ts";

test("the channel declaration names the capability, the message and the permission exchange of MCP channel servers", () => {
  expect(claude).toEqual({
    capability: "claude/channel",
    method: "notifications/claude/channel",
    permissionCapability: "claude/channel/permission",
    permissionRequest: "notifications/claude/channel/permission_request",
    permissionAnswer: "notifications/claude/channel/permission",
  });
});

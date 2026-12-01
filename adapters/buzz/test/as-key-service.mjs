// Runs the channel as the key service's side runs it (launch.mjs serve channel): the marker that says so is set, and
// the key is already in the environment. For test/session.test.mjs, which plays the pipe over MCP stdio.
globalThis[Symbol.for("ghost-protocol.buzz.key-service")] = true;
await import("../src/channel.mjs");

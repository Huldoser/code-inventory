---
'code-inventory': patch
---

Stop the compiler process when an MCP scan fails, instead of keeping it until the server exits. The server also accepts JSON-RPC batches, which protocol version 2025-03-26 requires, and the CLI no longer prints a stack trace when a reader such as `head` closes the pipe.

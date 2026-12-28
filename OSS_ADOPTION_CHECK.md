# OSS Adoption Check — Cutdesk v2

Lean dependency audit for public MIT release (checked 2026-12-28).

| Package | Version | License | Why adopted |
|---------|---------|---------|-------------|
| `hono` | `^4.6.14` | MIT | Tiny Web-Standard HTTP router with first-class SSE streaming & clean TypeScript types |
| `@hono/node-server` | `^1.13.7` | MIT | Lightweight Node adapter for Hono |
| `three` | `^0.172.0` | MIT | Industry-standard WebGL GLB/glTF 3D viewer, lazy-loaded as its own Vite chunk |
| `zod` | `^3.24.1` | MIT | Strict runtime validation for REST API and MCP tool payloads |
| `vite` (dev) | `^6.0.5` | MIT | Fast TS bundling, zero raw vendor dumps |
| `typescript` (dev) | `^5.7.2` | Apache-2.0 | Strict type checking across shared, server, CLI, MCP, and web |
| `tsx` (dev) | `^4.19.2` | MIT | Fast zero-build dev server runner |
| `node:sqlite` (stdlib) | Node >= 22.5 | MIT (Node.js) | Built-in WAL-mode SQLite — zero native addon compilation |

Total installed npm packages: **31** (zero native C++ build steps, zero copyleft dependencies, zero telemetry SDKs).

# RIM Animation Studio MCP — Grok connection

Public analysis-only MCP endpoint:

`https://rim-animation-mcp.dikijkot965.workers.dev/mcp`

Health check:

`https://rim-animation-mcp.dikijkot965.workers.dev/healthz`

Transport: stateless Streamable HTTP, JSON-RPC 2.0, MCP protocol version `2025-03-26`. No authentication is required because this edge endpoint has no project database, no write operations and no persistent storage.

## Tools

- `studio_capabilities` — returns the endpoint's capabilities and explicit deployment boundaries.
- `studio_ai_director_plan` — accepts a schema-v1 `.rimanim` project object and a scene ID, then creates a deterministic production plan covering Character Studio, Scene Studio, Animation, Quality Control, Render and Delivery.
- `studio_quality_repair_plan` — accepts a QC report and scene revision, then returns minimal repair proposals. It never mutates a scene.

## Grok

Add a custom MCP server using the Streamable HTTP transport and the URL above. No bearer token is required for this analysis-only endpoint.

## Important boundaries

This endpoint is a real, publicly deployed MCP service for testing protocol connectivity and the AI Director/QC analysis tools. It processes only the project/report payload explicitly sent with a tool call and does not persist it. It does not yet expose the full Node.js filesystem project tools, Supabase cloud storage, durable task store, distributed render queue or FFmpeg execution. Those require the separate Node.js MCP/worker services and a dedicated RIM Animation Studio Supabase project.

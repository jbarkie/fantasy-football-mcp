import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it } from "vitest";
import worker, { type Env } from "../src/index";
import { handleMcp, MAX_BATCH_SIZE, MAX_BODY_BYTES, MAX_STRING_LENGTH, validateArgs, type ToolDef } from "../src/mcp";

// The server's hand-rolled MCP handler is exercised with the official SDK client
// to check protocol compatibility.
const echo: ToolDef = {
  name: "echo",
  description: "Echo",
  inputSchema: { type: "object", properties: { text: { type: "string" }, n: { type: "integer", minimum: 1 } }, required: ["text"] },
  handler: async (a) => ({ said: a.text }),
};
const boom: ToolDef = { ...echo, name: "boom", handler: async () => { throw new Error("kaboom"); } };

async function connect(tools: ToolDef[]) {
  const client = new Client({ name: "test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("https://x.test/mcp"), {
    fetch: (url, init) => handleMcp(new Request(url, init as RequestInit), tools),
  });
  await client.connect(transport);
  return client;
}

describe("MCP protocol", () => {
  it("initializes, lists tools and calls them with the official client", async () => {
    const client = await connect([echo, boom]);
    expect(client.getServerVersion()?.name).toBe("fantasy-football");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["echo", "boom"]);
    const res: any = await client.callTool({ name: "echo", arguments: { text: "hi" } });
    expect(JSON.parse(res.content[0].text)).toEqual({ said: "hi" });
    await client.ping();
    await client.close();
  });

  it("returns tool errors and argument errors as isError results", async () => {
    const client = await connect([echo, boom]);
    const err: any = await client.callTool({ name: "boom", arguments: { text: "x" } });
    expect(err.isError).toBe(true);
    expect(err.content[0].text).toBe("kaboom");
    const bad: any = await client.callTool({ name: "echo", arguments: { n: 0 } });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toMatch(/missing required argument "text"/);
    await client.close();
  });

  it("rejects GET and answers notifications with 202", async () => {
    expect((await handleMcp(new Request("https://x.test/mcp"), [echo])).status).toBe(405);
    const note = new Request("https://x.test/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
    expect((await handleMcp(note, [echo])).status).toBe(202);
  });

  it("validates the schema subset", () => {
    const s = { type: "object" as const, properties: { xs: { type: "array", items: { type: "string" }, maxItems: 2 }, p: { type: "string", enum: ["QB"] } } };
    expect(validateArgs(s, { xs: ["a", "b"], p: "QB" })).toBeNull();
    expect(validateArgs(s, { xs: ["a", 1] })).toMatch(/xs\[1\]/);
    expect(validateArgs(s, { xs: ["a", "b", "c"] })).toMatch(/at most 2/);
    expect(validateArgs(s, { p: "RB" })).toMatch(/one of QB/);
    expect(validateArgs(s, { other: 1 })).toMatch(/unknown argument/);
  });

  it("caps string arguments, and a schema maxLength can only tighten that", () => {
    expect(MAX_STRING_LENGTH).toBe(256);
    const open = { type: "object" as const, properties: { text: { type: "string" }, xs: { type: "array", items: { type: "string" } } } };
    expect(validateArgs(open, { text: "a".repeat(MAX_STRING_LENGTH) })).toBeNull();
    expect(validateArgs(open, { text: "a".repeat(MAX_STRING_LENGTH + 1) })).toMatch(/at most 256 characters/);
    expect(validateArgs(open, { xs: ["a".repeat(MAX_STRING_LENGTH + 1)] })).toMatch(/xs\[0\].*at most 256/);
    const tight = { type: "object" as const, properties: { text: { type: "string", maxLength: 4 } } };
    expect(validateArgs(tight, { text: "four" })).toBeNull();
    expect(validateArgs(tight, { text: "five!" })).toMatch(/at most 4 characters/);
    const loose = { type: "object" as const, properties: { text: { type: "string", maxLength: 10_000 } } };
    expect(validateArgs(loose, { text: "a".repeat(MAX_STRING_LENGTH + 1) })).toMatch(/at most 256 characters/);
  });

  it("only serves the secret path", async () => {
    const env = { MCP_PATH_TOKEN: "secret" } as Env;
    expect((await worker.fetch(new Request("https://x.test/mcp/wrong", { method: "POST" }), env)).status).toBe(404);
    expect((await worker.fetch(new Request("https://x.test/mcp/secret"), env)).status).toBe(405);
  });

  it("accepts the exact token path and rejects other lengths without throwing", async () => {
    const env = { MCP_PATH_TOKEN: "secret" } as Env;
    const ping = (path: string) => new Request(`https://x.test${path}`, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    const ok = await worker.fetch(ping("/mcp/secret"), env);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ result: {} });
    for (const path of ["/mcp/secreX", "/mcp/s", "/mcp/secret-extra", "/mcp/SECRET", "/mcp/secret/more", "/other"]) {
      expect((await worker.fetch(ping(path), env)).status, path).toBe(404);
    }
    expect((await worker.fetch(ping("/mcp/"), { MCP_PATH_TOKEN: "" } as Env)).status).toBe(404);
    expect((await worker.fetch(ping("/mcp/secret"), { MCP_PATH_TOKEN: "" } as Env)).status).toBe(404);
  });

  it("compares the path with timingSafeEqual and does not skip unequal lengths", async () => {
    const subtle = crypto.subtle as SubtleCrypto & {
      timingSafeEqual: (a: ArrayBufferView, b: ArrayBufferView) => boolean;
    };
    const real = subtle.timingSafeEqual;
    const lengths: Array<[number, number]> = [];
    subtle.timingSafeEqual = (a, b) => {
      const view = (v: ArrayBuffer | ArrayBufferView) =>
        v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
      lengths.push([view(a).byteLength, view(b).byteLength]);
      return real(a, b);
    };
    try {
      const env = { MCP_PATH_TOKEN: "secret" } as Env;
      expect((await worker.fetch(new Request("https://x.test/mcp/secret"), env)).status).toBe(405);
      expect(lengths).toEqual([["/mcp/secret".length, "/mcp/secret".length]]);
      lengths.length = 0;
      expect((await worker.fetch(new Request("https://x.test/mcp/no"), env)).status).toBe(404);
      // Length mismatch compares the presented path to itself, so the call stays equal-length.
      expect(lengths).toEqual([["/mcp/no".length, "/mcp/no".length]]);
      lengths.length = 0;
      expect((await worker.fetch(new Request("https://x.test/mcp/secret"), { MCP_PATH_TOKEN: "" } as Env)).status).toBe(404);
      expect(lengths).toEqual([]);
    } finally {
      subtle.timingSafeEqual = real;
    }
  });
});

const post = (body: string) => new Request("https://x.test/mcp", { method: "POST", body });

describe("request limits", () => {
  it("rejects an oversized body with a JSON-RPC error and does not run tools", async () => {
    expect(MAX_BODY_BYTES).toBe(65536);
    let calls = 0;
    const spy: ToolDef = { ...echo, handler: async (a) => { calls++; return { said: a.text }; } };
    const res = await handleMcp(post("x".repeat(MAX_BODY_BYTES + 1)), [spy]);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      jsonrpc: "2.0", id: null,
      error: { code: -32600, message: "Request body exceeds maximum of 65536 bytes" },
    });
    expect(calls).toBe(0);
  });

  it("counts bytes, so a shorter multibyte string can still be too large", async () => {
    const body = `{"jsonrpc":"2.0","id":1,"method":"ping","pad":"${"é".repeat(40_000)}"}`;
    expect(body.length).toBeLessThan(MAX_BODY_BYTES);
    expect(new TextEncoder().encode(body).byteLength).toBeGreaterThan(MAX_BODY_BYTES);
    const res = await handleMcp(post(body), [echo]);
    expect(res.status).toBe(413);
  });

  it("accepts a body at the limit and a normal request", async () => {
    const core = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const res = await handleMcp(post(core + " ".repeat(MAX_BODY_BYTES - core.length)), [echo]);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ result: {} });
    const bad = await handleMcp(post("{"), [echo]);
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: { code: -32700 } });
  });

  it("rejects a declared content-length over the limit even when the bytes are a valid request", async () => {
    // A stream keeps the declared length; a string body would be rewritten to its real size.
    // The payload is a valid ping, so HTTP 413 can only come from that declared length.
    const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(payload));
        controller.close();
      },
    });
    const req = new Request("https://x.test/mcp", {
      method: "POST",
      headers: { "content-length": String(MAX_BODY_BYTES + 1) },
      body: stream,
      duplex: "half",
    } as RequestInit);
    const res = await handleMcp(req, [echo]);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      jsonrpc: "2.0", id: null,
      error: { code: -32600, message: "Request body exceeds maximum of 65536 bytes" },
    });
  });

  it("stops reading a stream once the body exceeds the limit", async () => {
    let pulled = 0;
    const chunk = new Uint8Array(1024);
    const stream = new ReadableStream({
      pull(controller) {
        pulled++;
        if (pulled > 1000) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
    });
    const req = new Request("https://x.test/mcp", { method: "POST", body: stream, duplex: "half" } as RequestInit);
    const res = await handleMcp(req, [echo]);
    expect(res.status).toBe(413);
    expect(pulled).toBeGreaterThan(MAX_BODY_BYTES / 1024);
    expect(pulled).toBeLessThan(80);
  });

  it("caps a batch at 10 messages and still runs those concurrently in order", async () => {
    expect(MAX_BATCH_SIZE).toBe(10);
    let calls = 0;
    const spy: ToolDef = { ...echo, handler: async (a) => { calls++; return { said: a.text }; } };
    const call = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "echo", arguments: { text: "hi" } } });
    const tooMany = await handleMcp(post(JSON.stringify(Array.from({ length: 11 }, (_, id) => call(id)))), [spy]);
    expect(tooMany.status).toBe(400);
    expect(await tooMany.json()).toEqual({
      jsonrpc: "2.0", id: null,
      error: { code: -32600, message: "Batch exceeds maximum of 10 messages" },
    });
    expect(calls).toBe(0);

    const ok = await handleMcp(post(JSON.stringify(Array.from({ length: 10 }, (_, id) => call(id)))), [spy]);
    expect(ok.status).toBe(200);
    const body = await ok.json() as { id: number }[];
    expect(body.map((r) => r.id)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(calls).toBe(10);
  });

  it("reports an over-long tool argument as a tool error", async () => {
    const res = await handleMcp(post(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "echo", arguments: { text: "a".repeat(MAX_STRING_LENGTH + 1) } },
    })), [echo]);
    expect(res.status).toBe(200);
    const body = await res.json() as { result: { isError: boolean; content: { text: string }[] } };
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toMatch(/at most 256 characters/);
  });
});

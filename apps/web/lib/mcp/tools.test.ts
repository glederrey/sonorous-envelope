import { describe, expect, it, vi } from "vitest";
import { createMcpHandler } from "mcp-handler";
import { SERVER_CAPABILITIES, registerTools, run } from "./tools";
import { SERVER_INSTRUCTIONS } from "./instructions";
import { INTERNAL_GUIDANCE } from "./guidance/internal";

// the image test runs a tool body without a database: the caller's client is never used
vi.mock("../supabase/bearer", () => ({ supabaseForToken: () => ({}) }));

const handler = createMcpHandler((s) => registerTools(s), { serverInfo: { name: "t", version: "0" }, instructions: SERVER_INSTRUCTIONS, capabilities: SERVER_CAPABILITIES });

async function rpc(method: string, params?: object) {
  const res = await handler(new Request("https://app.example/api/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }));
  const text = await res.text();
  const data = text.startsWith("event:") ? text.split("\n").find((l) => l.startsWith("data:"))!.slice(5) : text;
  return JSON.parse(data);
}

describe("MCP tools", () => {
  it("lists the seven tools with compact schemas", async () => {
    const r = await rpc("tools/list");
    const names = r.result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual(["get_feedback", "inspect", "listen", "moment", "save_moment", "set_sound", "silence", "start_session", "strudel_mode", "tell_developers"]);
    const set = r.result.tools.find((t: { name: string }) => t.name === "set_sound");
    expect(set.inputSchema.properties).toHaveProperty("mood"); // optional: left out, the last mood stays
    expect(JSON.stringify(set.inputSchema).length).toBeLessThan(10500);
    const strudel = r.result.tools.find((t: { name: string }) => t.name === "strudel_mode");
    expect(strudel.inputSchema.required).toContain("on");
    expect(strudel.inputSchema.properties.code.maxLength).toBe(5000);
    expect(JSON.stringify(strudel.inputSchema).length).toBeLessThan(4500);
  });

  it("offers no list-changed notifications, so a client keeps no stream open", async () => {
    // an advertised listChanged lets a client hold a subscriptions/listen stream, which keeps a Vercel function alive while idle
    const r = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    expect(r.result.capabilities.tools.listChanged).toBe(false);
  });

  it("stays under the length a client shows in full", () => {
    // two testers received the text cut off at about 4,000 characters
    expect(SERVER_INSTRUCTIONS.length).toBeLessThan(3950);
  });

  it("keeps the instructions short", () => {
    expect(SERVER_INSTRUCTIONS.split(/\s+/).length).toBeLessThan(650);
  });

  it("puts the rules that matter before the part a client may cut off", () => {
    // a client showed the model a truncated copy: keep the modes and the care rules early and the feedback reading, which the tool descriptions repeat, last
    const at = (s: string) => SERVER_INSTRUCTIONS.indexOf(s);
    expect(at("Three modes")).toBeGreaterThanOrEqual(0);
    expect(at("Three modes")).toBeLessThan(1200);
    expect(at("Care")).toBeLessThan(3500);
    expect(at("Reading the feedback")).toBeGreaterThan(at("Care"));
  });

  it("does not advertise features that are not built", () => {
    expect(SERVER_INSTRUCTIONS).not.toMatch(/spectrogram|strudel/i);
    expect(SERVER_INSTRUCTIONS).not.toMatch(/gesture/i); // removed in v0.12
  });

  it("frames the sound as the model's own state, written first", () => {
    expect(SERVER_INSTRUCTIONS).toMatch(/not .*first action/i);
    expect(SERVER_INSTRUCTIONS).not.toMatch(/play to the user|plays to the user/i);
  });

  it("keeps the internal-only rules in the guidance of that mode", () => {
    expect(INTERNAL_GUIDANCE).toMatch(/not a soundtrack/i);
    expect(INTERNAL_GUIDANCE).toMatch(/Say nothing about the sound/);
  });

  it("answers an unauthenticated tool call with a readable error result", async () => {
    const r = await rpc("tools/call", { name: "start_session", arguments: {} });
    expect(r.result.isError).toBe(true);
    expect(JSON.parse(r.result.content[0].text).error).toBe("unauthorized");
  });

  it("rejects a mood outside 0 to 1", async () => {
    const r = await rpc("tools/call", { name: "set_sound", arguments: { mood: { warmth: 2, closeness: 0, joy: 0, calm: 0, spontaneity: 0 } } });
    expect(r.result?.isError ?? true).toBe(true);
  });

  it("serialises the schemas the connector will load: new fields in, volume out, end on silence", async () => {
    const r = await rpc("tools/list");
    const tool = (n: string) => r.result.tools.find((t: { name: string }) => t.name === n);
    const synth = tool("set_sound").inputSchema.properties.synth.properties;
    expect(synth.osc.properties.stack).toBeDefined();
    expect(synth.pad.properties.notes.maxItems).toBe(5);
    expect(synth.lfo.items.properties.rate.maximum).toBe(80);
    expect(synth).not.toHaveProperty("volume");
    expect(tool("set_sound").inputSchema.properties).toHaveProperty("voice");
    expect(tool("set_sound").inputSchema.properties).not.toHaveProperty("rest_after"); // the sound never fades by itself
    expect(tool("silence").inputSchema.properties).toHaveProperty("end");
    expect(tool("set_sound").inputSchema.properties.mode.enum).toEqual(["self", "attuned", "jukebox"]);
    expect(tool("start_session").inputSchema.properties.mode.enum).toEqual(["auto", "self", "attuned", "jukebox"]);
    expect(tool("start_session").inputSchema.properties).toHaveProperty("voice");
    expect(synth.lfo.items.properties.rate.description).toMatch(/stay until you change them.*\[\]/);
    expect(tool("set_sound").inputSchema.properties.colour.description).toMatch(/stays until you change it/);
    expect(JSON.stringify(tool("set_sound").inputSchema).length).toBeLessThan(11000);
  });

  it("sends an image from a tool body as an image block, never inside the text", async () => {
    const ctx = { http: { authInfo: { token: "t", extra: { userId: "u" } } } };
    const r = await run(ctx, async () => ({ __image: { mime: "image/jpeg", base64: "QUJDRA==" }, of: "the current sound" }));
    expect(r.content[0]).toEqual({ type: "image", data: "QUJDRA==", mimeType: "image/jpeg" });
    expect(r.content[1]).toEqual({ type: "text", text: JSON.stringify({ of: "the current sound" }) });
    expect(JSON.stringify(r.structuredContent)).not.toContain("QUJDRA");
    expect(r.content.map((c) => ("text" in c ? c.text : "")).join("")).not.toContain("QUJDRA");
  });

  it("saves a keepsake with its own tool, apart from moment, with the listener_asked flag", async () => {
    const r = await rpc("tools/list");
    const moment = r.result.tools.find((t: { name: string }) => t.name === "moment");
    expect(moment.inputSchema.properties.action.enum).toEqual(["keep", "recall", "list"]);
    expect(moment.inputSchema.properties.listener_asked).toBeUndefined();
    expect(moment.description).toMatch(/save_moment/);
    const save = r.result.tools.find((t: { name: string }) => t.name === "save_moment");
    expect(save.inputSchema.required).toEqual(["name"]);
    expect(save.inputSchema.properties.listener_asked.type).toBe("boolean");
    expect(save.description).toMatch(/listener_asked/);
  });

  it("lists the snapshot choice on inspect", async () => {
    const r = await rpc("tools/list");
    const inspect = r.result.tools.find((t: { name: string }) => t.name === "inspect");
    expect(inspect.inputSchema.properties.what.enum).toEqual(["history", "snapshot"]);
  });
});

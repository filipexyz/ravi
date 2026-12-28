// Smoke for the SDKs that the CLI bundle now carries inside dist/ instead of
// node_modules. Built with the SAME externals as build:cli and run against the
// pruned package tree, so the bundled SDKs must load and construct their clients
// with nothing from node_modules except EXTERNALS. No network, no real key:
// constructing a client does not call the API.
//
// What it does NOT prove: a real API call, streaming/websocket paths (ElevenLabs
// realtime, E2B sandbox creation) and optional native addons (ws bufferutil).
import { ElevenLabsClient } from "@elevenlabs/elevenlabs-js";
import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenAI } from "@google/genai";
import { Sandbox } from "e2b";
import OpenAI from "openai";

const fake = "smoke-not-a-real-key";
const checks = {
  openai: typeof new OpenAI({ apiKey: fake }).chat.completions.create,
  googleGenAI: typeof new GoogleGenAI({ apiKey: fake }).models.generateContent,
  elevenlabs: typeof new ElevenLabsClient({ apiKey: fake }).textToSpeech.convert,
  e2b: typeof Sandbox.create,
  anthropicExternal: typeof new Anthropic({ apiKey: fake }).messages.create,
};
const bad = Object.entries(checks).filter(([, t]) => t !== "function");
if (bad.length) {
  console.error(JSON.stringify({ failed: bad }));
  process.exit(1);
}
console.log(JSON.stringify({ ok: true, checks }));

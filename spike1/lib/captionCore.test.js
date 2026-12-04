import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPrompt } from "./captionCore.js";

test("Threads prompts carry the 500-char / single-tag rules; Instagram keeps its hashtags", () => {
  const th = buildPrompt({ mode: "polish", draft: "Promo atap 20% sampai Minggu #atap #rumah", platform: "threads", postType: "threads" });
  assert.match(th, /Tulis ulang jadi satu postingan Threads/);
  assert.match(th, /MAKSIMAL 450 karakter/);
  assert.doesNotMatch(th, /3-6 tagar/);
  const ig = buildPrompt({ mode: "generate", platform: "instagram", postType: "feed" });
  assert.match(ig, /3-6 tagar/);
  assert.doesNotMatch(ig, /450 karakter/);
});

test("Gemini 503 'high demand' falls back to the lighter model", async () => {
  process.env.GEMINI_API_KEY = "k";
  const { generateCaption } = await import("./captionCore.js");
  const hits = [];
  globalThis.fetch = async (url) => {
    hits.push(String(url).match(/models\/([^:]+)/)[1]);
    return hits.length === 1
      ? { ok: false, status: 503, json: async () => ({ error: { message: "high demand" } }) }
      : { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: "Halo Threads" }] } }] }) };
  };
  assert.equal(await generateCaption({ mode: "generate", platform: "threads" }), "Halo Threads");
  assert.deepEqual(hits, ["gemini-flash-latest", "gemini-flash-lite-latest"]);
});

test("both Gemini models overloaded → a plain Indonesian message", async () => {
  process.env.GEMINI_API_KEY = "k";
  const { generateCaption } = await import("./captionCore.js");
  globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({ error: { message: "This model is currently experiencing high demand." } }) });
  await assert.rejects(generateCaption({ mode: "generate", platform: "threads" }), /AI sedang sibuk/);
});

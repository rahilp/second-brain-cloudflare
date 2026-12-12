// Stand-in for the Workers AI binding, used only by the worker smoke check
// (scripts/smoke/worker-smoke.mjs). Workers AI exists only on Cloudflare, and
// this check runs with no Cloudflare account, so models are faked:
//   - embeddings are a deterministic hashed bag of words (384 dimensions, the
//     size of the real index), so texts sharing words score close together;
//   - the reranker keeps the order it was given;
//   - chat prompts get canned answers shaped like the real model's.
// Nothing here judges answer quality. The check is that the Worker's own code
// runs end to end in the real runtime.
const DIM = 384;

function embed(text) {
  const v = new Array(DIM).fill(0);
  for (const word of String(text).toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    let h = 2166136261;
    for (const ch of word) {
      h ^= ch.charCodeAt(0);
      h = Math.imul(h, 16777619);
    }
    v[(h >>> 0) % DIM] += 1;
  }
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}

function sse(text) {
  return new ReadableStream({
    start(controller) {
      const enc = new TextEncoder();
      controller.enqueue(enc.encode(`data: ${JSON.stringify({ response: text })}\n\n`));
      controller.enqueue(enc.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
}

function reply(opts, text) {
  return opts?.stream ? sse(text) : { response: text };
}

export default function () {
  return {
    async run(model, opts) {
      if (model.includes("bge-reranker")) {
        return { response: (opts?.contexts ?? []).map((_, i) => ({ id: i, score: 1 - i * 0.01 })) };
      }
      if (model.includes("bge")) {
        const texts = Array.isArray(opts?.text) ? opts.text : [opts?.text];
        return { shape: [texts.length, DIM], data: texts.map(embed) };
      }
      const prompt = (opts?.messages ?? []).map((m) => m.content).join("\n") + (opts?.prompt ?? "");
      if (prompt.includes("Choose exactly one action")) return reply(opts, '{"action":"keep_both"}');
      if (prompt.includes("contradicts")) return reply(opts, '{"contradicts": false}');
      if (prompt.includes("Classify this memory")) return reply(opts, '{"kind":"note","status":"draft"}');
      return reply(opts, "(smoke summary)");
    },
  };
}

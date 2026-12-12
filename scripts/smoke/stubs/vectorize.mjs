// Stand-in for the Vectorize binding, used only by the worker smoke check
// (scripts/smoke/worker-smoke.mjs). Vectorize exists only on Cloudflare; this
// keeps vectors in memory and supports the metadata filters the Worker uses
// ($eq, $in, $ne and plain equality). One store per smoke run.
const store = new Map();

const cosine = (a, b) => a.reduce((sum, x, i) => sum + x * b[i], 0);

function matches(vector, filter) {
  if (!filter) return true;
  return Object.entries(filter).every(([key, want]) => {
    const have = (vector.metadata ?? {})[key];
    if (want && typeof want === "object") {
      if ("$eq" in want && have !== want.$eq) return false;
      if ("$in" in want && !(have !== undefined && want.$in.includes(have))) return false;
      if ("$ne" in want && have === want.$ne) return false;
      return true;
    }
    return have === want;
  });
}

function put(vectors) {
  for (const v of vectors) {
    store.set(v.id, { id: v.id, values: Array.from(v.values), metadata: v.metadata, namespace: v.namespace });
  }
  return { mutationId: `m${Date.now()}`, ids: vectors.map((v) => v.id), count: vectors.length };
}

export default function () {
  return {
    insert: async (vectors) => put(vectors),
    upsert: async (vectors) => put(vectors),
    deleteByIds: async (ids) => {
      for (const id of ids) store.delete(id);
      return { mutationId: `d${Date.now()}`, ids, count: ids.length };
    },
    getByIds: async (ids) => ids.map((id) => store.get(id)).filter(Boolean),
    describe: async () => ({ dimensions: 384, vectorsCount: store.size }),
    query: async (vector, opts = {}) => {
      const query = Array.from(vector);
      const found = [...store.values()]
        .filter((v) => matches(v, opts.filter))
        .map((v) => ({
          id: v.id,
          score: cosine(query, v.values),
          metadata: opts.returnMetadata ? v.metadata : undefined,
          values: opts.returnValues ? v.values : undefined,
        }))
        .sort((a, b) => b.score - a.score)
        .slice(0, opts.topK ?? 5);
      return { matches: found, count: found.length };
    },
  };
}

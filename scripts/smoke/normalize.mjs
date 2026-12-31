// Masks everything that differs between two healthy runs, so a diff shows
// behaviour, not noise.
export function normalize(text, origin) {
  return String(text ?? "")
    .replaceAll(origin, "<origin>")
    .replace(/ws-[0-9a-f-]{36}/g, "ws-<id>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z?/g, "<time>")
    .replace(/\d{4}-\d{2}-\d{2}/g, "<date>")
    .replace(/<date> \d{2}:\d{2} UTC\b/g, "<date> <clock> UTC")
    .replace(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2}, \d{4}/g, "<date>")
    .replace(/\b1[6-9]\d{11}\b/g, "<ms>")
    .replace(/\b1[6-9]\d{8}\b/g, "<s>")
    .replace(/"pcv1-[^"]*"/g, '"pcv1-<etag>"')
    .replace(/("?receipt"?:\s*"?)[0-9a-f]{6,}/g, "$1<receipt>")
    .replace(/[A-Za-z0-9_-]{32,}/g, "<opaque>");
}

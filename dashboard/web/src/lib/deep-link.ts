const TOPIC_RE = /^[A-Za-z0-9._-]+$/;

function parseStackParam(raw: string | null): string[] {
  if (!raw) return [];
  const items: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed || !TOPIC_RE.test(trimmed)) continue;
    if (items[items.length - 1] === trimmed) continue;
    items.push(trimmed);
  }
  return items;
}

export function getDeepLinkedTopic(search = "", hash = "") {
  const query = new URLSearchParams(search);
  const fromSearch = query.get("topic")?.trim();
  if (fromSearch && TOPIC_RE.test(fromSearch)) return fromSearch;
  const hashQuery = new URLSearchParams(String(hash || "").replace(/^#/, ""));
  const fromHash = hashQuery.get("topic")?.trim();
  return fromHash && TOPIC_RE.test(fromHash) ? fromHash : null;
}

export function getDeepLinkedStack(search = "", hash = ""): string[] {
  const query = new URLSearchParams(search);
  const fromSearch = parseStackParam(query.get("stack"));
  if (fromSearch.length > 0) return fromSearch;

  const hashQuery = new URLSearchParams(String(hash || "").replace(/^#/, ""));
  const fromHash = parseStackParam(hashQuery.get("stack"));
  if (fromHash.length > 0) return fromHash;

  const single = getDeepLinkedTopic(search, hash);
  return single ? [single] : [];
}

export function buildTopicUrl(topic: string, pathname = "/") {
  const query = new URLSearchParams({ topic });
  return `${pathname}?${query.toString()}`;
}

export function buildStackUrl(stack: string[], pathname = "/") {
  const clean = stack.filter((item) => TOPIC_RE.test(item));
  if (clean.length === 0) return pathname;
  if (clean.length === 1) return buildTopicUrl(clean[0], pathname);
  const query = new URLSearchParams();
  query.set("topic", clean[clean.length - 1]);
  query.set("stack", clean.join(","));
  return `${pathname}?${query.toString()}`;
}

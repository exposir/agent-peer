const TOPIC_RE = /^[A-Za-z0-9._-]+$/;

export function getDeepLinkedTopic(search = "", hash = "") {
  const query = new URLSearchParams(search);
  const fromSearch = query.get("topic")?.trim();
  if (fromSearch && TOPIC_RE.test(fromSearch)) return fromSearch;
  const hashQuery = new URLSearchParams(String(hash || "").replace(/^#/, ""));
  const fromHash = hashQuery.get("topic")?.trim();
  return fromHash && TOPIC_RE.test(fromHash) ? fromHash : null;
}

export function buildTopicUrl(topic: string, pathname = "/") {
  const query = new URLSearchParams({ topic });
  return `${pathname}?${query.toString()}`;
}

import type { MailStore } from "../state/mail";

/** Moves the open message up/down the list (j/k, arrow keys). Opening marks it read. */
export function moveActive(m: Pick<MailStore, "list" | "activeId" | "open">, delta: 1 | -1): void {
  const items = m.list.items;
  if (items.length === 0) return;
  const i = items.findIndex((x) => x.id === m.activeId);
  const next = i < 0 ? (delta === 1 ? 0 : items.length - 1) : Math.min(items.length - 1, Math.max(0, i + delta));
  const id = items[next]?.id;
  if (id && id !== m.activeId) m.open(id);
}

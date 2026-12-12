/** Drag payload for moving messages between folders. dataTransfer cannot be read during dragover, so it is mirrored here. */
export const DRAG_MIME = "application/x-pm-mail";
let payload: string[] | null = null;

export function beginDrag(e: { dataTransfer: DataTransfer | null }, keys: string[], label: string): void {
  payload = keys;
  const dt = e.dataTransfer;
  if (!dt) return;
  dt.effectAllowed = "move";
  dt.setData(DRAG_MIME, JSON.stringify(keys));
  dt.setData("text/plain", label); // a harmless fallback for drops outside the app
}

export const currentDrag = (): string[] | null => payload;
export function endDrag(): void {
  payload = null;
}

import { open, save } from "@tauri-apps/plugin-dialog";
import { inTauri, ipc, usingMock } from "../ipc/client";

/** Native file dialogs in Tauri; a plain <input type=file> in the browser mock (which only yields file names). */
export async function pickFiles(): Promise<string[]> {
  if (inTauri() && !usingMock()) {
    const r = await open({ multiple: true, directory: false });
    return Array.isArray(r) ? r : r ? [r] : [];
  }
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.onchange = () => resolve([...(input.files ?? [])].map((f) => f.name));
    input.oncancel = () => resolve([]);
    input.click();
  });
}

/** Returns the chosen destination path, or null if the user cancelled. */
export async function pickSavePath(defaultName: string): Promise<string | null> {
  if (inTauri() && !usingMock()) return save({ defaultPath: defaultName });
  return `Downloads\\${defaultName}`;
}

/** Opens a link in the system browser through the engine, which re-validates the URL (http, https, mailto). */
export async function openExternal(url: string): Promise<void> {
  await ipc.openExternal({ url });
}

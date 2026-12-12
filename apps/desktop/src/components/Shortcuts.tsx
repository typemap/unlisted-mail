import { useMail } from "../state/mail";
import { CloseButton, Kbd, Modal } from "./ui";

const GROUPS: { title: string; items: [string[], string][] }[] = [
  {
    title: "Navigate",
    items: [
      [["j", "↓"], "Next message"],
      [["k", "↑"], "Previous message"],
      [["Ctrl", "K"], "Search"],
      [["/"], "Search"],
      [["Esc"], "Close / clear"],
    ],
  },
  {
    title: "Act",
    items: [
      [["e"], "Archive"],
      [["#"], "Delete"],
      [["s"], "Star / unstar"],
      [["u"], "Mark as unread"],
      [["x"], "Select message"],
      [["Ctrl", "A"], "Select all"],
    ],
  },
  {
    title: "Write",
    items: [
      [["c"], "Compose"],
      [["r"], "Reply"],
      [["a"], "Reply all"],
      [["f"], "Forward"],
      [["Ctrl", "Enter"], "Send"],
    ],
  },
];

export function Shortcuts() {
  const m = useMail();
  return (
    <Modal title="Keyboard shortcuts" onClose={() => m.setOverlay(null)} width={560} labelledBy="short-title">
      <header className="flex items-center justify-between border-b border-line px-5 py-3.5">
        <h2 id="short-title" className="text-lg font-semibold tracking-tight">
          Keyboard shortcuts
        </h2>
        <CloseButton onClick={() => m.setOverlay(null)} />
      </header>
      <div className="grid gap-6 p-5 sm:grid-cols-3">
        {GROUPS.map((g) => (
          <section key={g.title} aria-label={g.title}>
            <h3 className="mb-2 font-mono text-[11px] uppercase tracking-[0.08em] text-fg-3">{g.title}</h3>
            <dl className="space-y-2">
              {g.items.map(([keys, label]) => (
                <div key={label + keys.join("")} className="flex items-center justify-between gap-3">
                  <dt className="text-[13px] text-fg-2">{label}</dt>
                  <dd className="flex shrink-0 gap-1">
                    {keys.map((k) => (
                      <Kbd key={k}>{k}</Kbd>
                    ))}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </Modal>
  );
}

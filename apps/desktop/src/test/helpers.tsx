import { render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { App } from "../App";
import { setBackend } from "../ipc/client";
import { createMockBackend } from "../ipc/mock";
import type { MockBackend, MockOptions } from "../ipc/mock";

export function setup(opts: MockOptions = {}): { backend: MockBackend; user: ReturnType<typeof userEvent.setup> } {
  const backend = createMockBackend({ latency: 0, ambient: false, ...opts });
  setBackend(backend);
  const user = userEvent.setup();
  render(<App />);
  return { backend, user };
}

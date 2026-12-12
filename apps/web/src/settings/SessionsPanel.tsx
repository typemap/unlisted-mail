import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DesktopTower } from "@phosphor-icons/react";
import {
  devicesKey,
  fetchDevices,
  fetchSessions,
  revokeDeviceById,
  revokeSessionById,
  sessionsKey,
} from "../api/auth";
import type { DeviceRow, SessionRow } from "../api/auth";
import { Button, Notice, Spinner } from "../components/ui";
import { absoluteTime, ConfirmButton, ErrorNotice, relativeTime } from "./bits";

function Time({ iso }: { iso: string }) {
  return (
    <time dateTime={iso} title={absoluteTime(iso)}>
      {relativeTime(iso)}
    </time>
  );
}

function Badge({ children }: { children: string }) {
  return (
    <span className="rounded-full border border-line-strong px-2 py-px font-mono text-2xs font-medium text-fg-2">
      {children}
    </span>
  );
}

export function SessionsPanel() {
  const queryClient = useQueryClient();
  const sessions = useQuery({
    queryKey: sessionsKey,
    queryFn: ({ signal }) => fetchSessions(signal),
    retry: false,
  });
  const devices = useQuery({
    queryKey: devicesKey,
    queryFn: ({ signal }) => fetchDevices(signal),
    retry: false,
  });
  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: sessionsKey }),
      queryClient.invalidateQueries({ queryKey: devicesKey }),
    ]);

  const revokeSession = useMutation({ mutationFn: revokeSessionById, onSettled: refresh });
  const revokeDevice = useMutation({ mutationFn: revokeDeviceById, onSettled: refresh });
  const revokeOthers = useMutation({
    mutationFn: async (ids: string[]) => {
      const results = await Promise.allSettled(ids.map((id) => revokeSessionById(id)));
      const failed = results.find((r) => r.status === "rejected");
      if (failed) throw (failed as PromiseRejectedResult).reason;
    },
    onSettled: refresh,
  });
  const [pendingId, setPendingId] = useState<string | null>(null);

  if (sessions.isPending || devices.isPending) return <Spinner label="Loading sessions…" />;
  if (sessions.isError || devices.isError) {
    return (
      <div className="flex flex-col items-start gap-3">
        <ErrorNotice error={sessions.error ?? devices.error} />
        <Button
          onClick={() => {
            void sessions.refetch();
            void devices.refetch();
          }}
        >
          Retry
        </Button>
      </div>
    );
  }

  const rows: SessionRow[] = sessions.data.sessions;
  const others = rows.filter((s) => !s.current);
  const actionError = revokeSession.error ?? revokeDevice.error ?? revokeOthers.error;

  return (
    <div className="flex flex-col gap-8">
      {actionError && <ErrorNotice error={actionError} />}

      <section aria-labelledby="sess-h">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 id="sess-h" className="m-0 text-[1.0625rem] font-semibold tracking-[-0.015em] text-fg">
            Sessions
          </h3>
          {others.length > 0 && (
            <ConfirmButton
              label="Log out other sessions"
              prompt={`End ${others.length} other ${others.length === 1 ? "session" : "sessions"}?`}
              confirmLabel="Log out others"
              busy={revokeOthers.isPending}
              onConfirm={() => revokeOthers.mutate(others.map((s) => s.id))}
            />
          )}
        </div>
        <ul className="m-0 list-none divide-y divide-line border-y border-line p-0">
          {rows.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2.5">
              <div className="min-w-0">
                <p className="m-0 flex items-center gap-2 text-sm text-fg">
                  <DesktopTower size={16} aria-hidden="true" className="shrink-0 text-fg-3" />
                  <span className="truncate">{s.deviceLabel ?? "Unknown device"}</span>
                  {s.current && <Badge>This session</Badge>}
                </p>
                <p className="m-0 mt-0.5 pl-6 text-xs text-fg-3">
                  Active <Time iso={s.lastSeenAt} /> · started <Time iso={s.createdAt} />
                </p>
              </div>
              {!s.current && (
                <ConfirmButton
                  label="Revoke"
                  ariaLabel={`Revoke session on ${s.deviceLabel ?? "unknown device"}`}
                  prompt="End this session?"
                  confirmLabel="Revoke"
                  busy={revokeSession.isPending && pendingId === s.id}
                  onConfirm={() => {
                    setPendingId(s.id);
                    revokeSession.mutate(s.id);
                  }}
                />
              )}
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="dev-h">
        <h3 id="dev-h" className="m-0 mb-1 text-[1.0625rem] font-semibold tracking-[-0.015em] text-fg">
          Devices
        </h3>
        <p className="m-0 mb-2 max-w-[60ch] text-xs text-fg-3">
          Removing a device ends all of its sessions.
        </p>
        <ul className="m-0 list-none divide-y divide-line border-y border-line p-0">
          {devices.data.devices.map((d: DeviceRow) => (
            <li key={d.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2.5">
              <div className="min-w-0">
                <p className="m-0 flex items-center gap-2 text-sm text-fg">
                  <span className="truncate">{d.label}</span>
                  {d.current && <Badge>This device</Badge>}
                </p>
                <p className="m-0 mt-0.5 text-xs text-fg-3">
                  {d.userAgentFamily ? `${d.userAgentFamily} · ` : ""}
                  {d.activeSessions} active {d.activeSessions === 1 ? "session" : "sessions"}
                  {d.lastSeenDay ? ` · last seen ${d.lastSeenDay}` : ""}
                </p>
              </div>
              {d.current ? (
                <span className="text-xs text-fg-3">Use Log out to leave this device</span>
              ) : (
                <ConfirmButton
                  label="Remove device"
                  ariaLabel={`Remove device ${d.label}`}
                  prompt="Remove it and end its sessions?"
                  confirmLabel="Remove"
                  onConfirm={() => revokeDevice.mutate(d.id)}
                />
              )}
            </li>
          ))}
        </ul>
        {devices.data.devices.length === 0 && <Notice tone="info">No devices recorded.</Notice>}
      </section>
    </div>
  );
}

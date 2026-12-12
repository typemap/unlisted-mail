import { useQueryClient } from "@tanstack/react-query";
import { sessionKey } from "../api/auth";

/** Drops every cached query except the session marker, then marks the user as logged out. */
export function useSignedOut(): () => void {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.cancelQueries();
    queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== sessionKey[0] });
    queryClient.setQueryData(sessionKey, null);
  };
}

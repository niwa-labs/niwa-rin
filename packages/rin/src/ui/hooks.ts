/**
 * Shared browser hooks for Rin's trusted UI screens built strictly on `@niwa-labs/niwa/ui`.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useLive, useNiwa, type NiwaClient, type ViewerSummary } from "@niwa-labs/niwa/ui";

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error !== null && typeof error === "object") {
    const obj = error as { details?: { message?: unknown }; message?: unknown };
    if (typeof obj.details?.message === "string") return obj.details.message;
    if (typeof obj.message === "string") return obj.message;
  }
  return String(error);
}

export function errorCode(error: unknown): string {
  if (error !== null && typeof error === "object") {
    const obj = error as { details?: { code?: unknown }; code?: unknown };
    if (typeof obj.details?.code === "string") return obj.details.code;
    if (typeof obj.code === "string") return obj.code;
  }
  return "";
}

export function isDeniedError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  const code = errorCode(error);
  return status === 401 || status === 403 || code === "FORBIDDEN" || code === "denied";
}

export function isUnavailableError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  const code = errorCode(error);
  const msg = errorMessage(error);
  return (
    status === 404 ||
    code === "NOT_FOUND" ||
    code === "UNAVAILABLE" ||
    code === "UNKNOWN_ACTION" ||
    code === "unavailable" ||
    code === "not_found" ||
    /unknown action|not registered|action not found|недоступн/i.test(msg)
  );
}

export interface ViewerState {
  readonly summary: ViewerSummary | null;
  readonly loading: boolean;
  readonly isOwner: boolean;
  readonly canCall: (action: string) => boolean;
}

/** Resolve viewer identity and capabilities from `NiwaClient.viewer()`. */
export function useViewerSummary(): ViewerState {
  const client = useNiwa();
  const [summary, setSummary] = useState<ViewerSummary | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    client
      .viewer()
      .then((res) => {
        if (alive) setSummary(res);
      })
      .catch(() => {
        if (alive) setSummary(null);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [client]);

  const canCall = useCallback(
    (action: string): boolean => {
      if (summary === null) return false;
      if (summary.isOwner) return true;
      if (summary.allowedActions === undefined) return false;
      return summary.allowedActions.includes("*") || summary.allowedActions.includes(action);
    },
    [summary],
  );

  return {
    summary,
    loading,
    isOwner: summary?.isOwner ?? false,
    canCall,
  };
}

export interface ActionQueryOptions {
  readonly enabled?: boolean;
  readonly liveTopic?: string;
  readonly extraTopics?: readonly string[];
  /** When true, avoids replacing rendered data while user is actively editing forms/review selections. */
  readonly protectEdits?: boolean;
}

export interface ActionQueryResult<O> {
  readonly data: O | undefined;
  readonly loading: boolean;
  readonly error: Error | null;
  readonly stale: boolean;
  readonly updatedAt: number;
  readonly refetch: (force?: boolean) => Promise<void>;
}

function isUserEditing(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(
    document.querySelector(
      '[data-protect="true"],details[open],textarea:focus,input:focus,[aria-busy="true"]',
    ),
  );
}

/**
 * Invoke a read action through `NiwaClient.call` with live invalidation via `useLive` / `client.on`.
 */
export function useActionQuery<O, I extends Record<string, unknown> = Record<string, unknown>>(
  action: string,
  input: I,
  opts: ActionQueryOptions = {},
): ActionQueryResult<O> {
  const client = useNiwa();
  const enabled = opts.enabled ?? true;
  const protectEdits = opts.protectEdits ?? false;
  const inputKey = JSON.stringify(input);
  const extraTopicsKey = (opts.extraTopics ?? []).join("\0");

  const [data, setData] = useState<O | undefined>(undefined);
  const [loading, setLoading] = useState<boolean>(enabled);
  const [error, setError] = useState<Error | null>(null);
  const [stale, setStale] = useState(false);
  const [updatedAt, setUpdatedAt] = useState(0);

  const seqRef = useRef(0);
  const loadedRef = useRef(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inputRef = useRef(input);
  inputRef.current = input;

  const fetchNow = useCallback(
    async (force = false) => {
      if (!enabled) {
        setLoading(false);
        return;
      }
      const n = ++seqRef.current;
      if (!loadedRef.current) setLoading(true);
      try {
        const result = await client.call<O, I>(action, inputRef.current);
        if (seqRef.current !== n) return;
        if (!force && protectEdits && loadedRef.current && isUserEditing()) {
          setStale(true);
          return;
        }
        setData(result);
        loadedRef.current = true;
        setError(null);
        setStale(false);
        setUpdatedAt(Date.now());
      } catch (err) {
        if (seqRef.current !== n) return;
        const wrapped = err instanceof Error ? err : new Error(errorMessage(err));
        setError(wrapped);
        if (isDeniedError(err)) {
          setData(undefined);
          loadedRef.current = false;
        }
      } finally {
        if (seqRef.current === n) setLoading(false);
      }
    },
    [client, action, enabled, inputKey, protectEdits],
  );

  const scheduleRefetch = useCallback(() => {
    if (!enabled) return;
    if (debounceRef.current !== null) return;
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null;
      void fetchNow(false);
    }, 220);
  }, [enabled, fetchNow]);

  useEffect(() => {
    loadedRef.current = false;
    void fetchNow(true);
    return () => {
      if (debounceRef.current !== null) {
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
    };
  }, [fetchNow]);

  useLive(opts.liveTopic ?? "", {
    enabled: enabled && Boolean(opts.liveTopic),
    onEvent: scheduleRefetch,
  });

  useEffect(() => {
    if (!enabled || !opts.extraTopics || opts.extraTopics.length === 0) return;
    const unsubs = opts.extraTopics.map((topic) => client.on(topic, scheduleRefetch));
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [client, enabled, extraTopicsKey, scheduleRefetch]);

  return {
    data,
    loading,
    error,
    stale,
    updatedAt,
    refetch: fetchNow,
  };
}

/** Follow cursor pagination across a Niwa action returning `{ [field]: T[], nextCursor?: string }`. */
export async function callAllPages<T = Record<string, unknown>>(
  client: NiwaClient,
  action: string,
  params: Record<string, unknown> = {},
  field = "items",
  first?: Record<string, unknown>,
  maxPages = 12,
): Promise<T[]> {
  const rows: T[] = [];
  let cursor: string | undefined;
  const seen = new Set<string>();
  let pageCount = 0;
  let seeded = first;

  do {
    pageCount += 1;
    const page =
      seeded ??
      (await client.call<Record<string, unknown>>(action, {
        limit: 20,
        ...params,
        ...(cursor === undefined ? {} : { cursor }),
      }));
    seeded = undefined;
    const list = page[field];
    if (!Array.isArray(list)) {
      throw new Error("Не удалось прочитать список");
    }
    rows.push(...(list as T[]));
    const next = typeof page["nextCursor"] === "string" ? page["nextCursor"] : undefined;
    if (next !== undefined) {
      if (seen.has(next)) break;
      seen.add(next);
    }
    cursor = next;
  } while (cursor !== undefined && pageCount < maxPages);

  return rows;
}

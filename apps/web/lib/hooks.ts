"use client";

import { useEffect, useState } from "react";

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? "";
const cache = new Map<string, unknown>();

async function load<T>(path: string): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = (await res.json()) as T;
  cache.set(path, json);
  return json;
}

export function clearLiveDataCache() {
  cache.clear();
}

export function prefetchLiveData(paths: string[]) {
  for (const path of paths) {
    if (!cache.has(path)) load(path).catch(() => {});
  }
}

interface LiveState<T> {
  path: string | null;
  data: T;
  error: string | null;
}

/**
 * Fetch live data from the API.
 * Shows the last response for this path straight away when one is cached,
 * and falls back to `fallback` if the API is unreachable or returns an error.
 */
export function useLiveData<T>(path: string, fallback: T): { data: T; loading: boolean; error: string | null } {
  const [state, setState] = useState<LiveState<T>>(() =>
    cache.has(path) ? { path, data: cache.get(path) as T, error: null } : { path: null, data: fallback, error: null },
  );

  useEffect(() => {
    let cancelled = false;
    load<T>(path)
      .then((json) => {
        if (!cancelled) setState({ path, data: json, error: null });
      })
      .catch((err: Error) => {
        if (!cancelled) setState((previous) => ({ path, data: previous.data, error: err.message }));
      });
    return () => {
      cancelled = true;
    };
  }, [path]);

  const current = state.path === path;
  return { data: state.data, loading: !current, error: current ? state.error : null };
}

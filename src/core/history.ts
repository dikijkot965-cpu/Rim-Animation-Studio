export type HistoryState<T> = {
  past: T[];
  future: T[];
  limit: number;
};

export type HistoryTransition<T> = {
  history: HistoryState<T>;
  value: T;
};

export function createHistory<T>(limit = 80): HistoryState<T> {
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 80;
  return { past: [], future: [], limit: safeLimit };
}

export function recordHistory<T>(state: HistoryState<T>, snapshot: T): HistoryState<T> {
  return {
    ...state,
    past: [...state.past, snapshot].slice(-state.limit),
    future: [],
  };
}

export function undoHistory<T>(
  state: HistoryState<T>,
  current: T,
): HistoryTransition<T> | null {
  if (state.past.length === 0) return null;

  const value = state.past[state.past.length - 1];
  return {
    value,
    history: {
      ...state,
      past: state.past.slice(0, -1),
      future: [current, ...state.future].slice(0, state.limit),
    },
  };
}

export function redoHistory<T>(
  state: HistoryState<T>,
  current: T,
): HistoryTransition<T> | null {
  if (state.future.length === 0) return null;

  const value = state.future[0];
  return {
    value,
    history: {
      ...state,
      past: [...state.past, current].slice(-state.limit),
      future: state.future.slice(1),
    },
  };
}

import { useState, useEffect, useRef } from "react";
export function useCountdown(duration: number) {
  const [ms, setMs] = useState(duration * 1000),
    [running, start] = useState(false);
  const end = useRef(0);
  useEffect(() => {
    if (!running) return;
    const tick = () => {
      const left = Math.max(0, end.current - Date.now());
      setMs(left);
      if (!left) start(false);
    };
    const timer = setInterval(tick, 200);
    return () => clearInterval(timer);
  }, [running]);
  return {
    seconds: Math.ceil(ms / 1000),
    running,
    toggle() {
      if (running) {
        setMs(Math.max(0, end.current - Date.now()));
        start(false);
      } else {
        const left = ms || duration * 1000;
        end.current = Date.now() + left;
        setMs(left);
        start(true);
      }
    },
    reset() {
      start(false);
      setMs(duration * 1000);
    },
  };
}
export function useDebounce<T>(value: T, delay = 250) {
  const [out, set] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => set(() => value), delay);
    return () => clearTimeout(id);
  }, [value, delay]);
  return out;
}
export function useUndoRedo<T>(initial: T) {
  const [state, update] = useState({ items: [initial], index: 0 });
  return {
    value: state.items[state.index]!,
    canUndo: state.index > 0,
    canRedo: state.index < state.items.length - 1,
    set(value: T) {
      update(({ items, index }) => {
        const next = [...items.slice(0, index + 1), value].slice(-100);
        return { items: next, index: next.length - 1 };
      });
    },
    undo() {
      update((s) => ({ ...s, index: Math.max(0, s.index - 1) }));
    },
    redo() {
      update((s) => ({ ...s, index: Math.min(s.items.length - 1, s.index + 1) }));
    },
  };
}

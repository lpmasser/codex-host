import {
  NATIVE_MODULE_CATALOG_UPDATED_EVENT,
  readRendererAppScope,
} from "@codexhost/desktop-control/renderer-bindings";
import { loadCodexNativeServices } from "./codex-native-services.js";

export interface JotaiStore {
  get(atom: unknown): unknown;
  set(atom: unknown, ...args: unknown[]): unknown;
  sub(atom: unknown, listener: () => void): () => void;
}

export interface JotaiFlushHook {
  (): void;
  add(callback: () => void): () => void;
}

export interface JotaiChangeHook {
  (atom: unknown): void;
  add(atom: unknown, callback: (atom?: unknown) => void): () => void;
}

export interface JotaiStoreHooks {
  c?: JotaiChangeHook;
  f?: JotaiFlushHook;
  [key: string]: unknown;
}

export type JotaiBuildingBlocks = readonly [
  atomStateMap: WeakMap<object, unknown>,
  mountedMap: WeakMap<object, unknown>,
  invalidatedAtoms: WeakMap<object, unknown>,
  changedAtoms: Set<unknown>,
  mountCallbacks: Set<unknown>,
  unmountCallbacks: Set<unknown>,
  storeHooks: JotaiStoreHooks,
  ...rest: unknown[],
];

export type JotaiBuildingBlocksGetter = (store: JotaiStore) => unknown;

type RecomputeInvalidatedAtoms = (buildingBlocks: JotaiBuildingBlocks, store: JotaiStore) => void;

const FLUSH_GUARD_INSTALLED = Symbol("codexhost.jotaiFlushGuard");
const MAX_FLUSH_WAVES = 1000;

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function isJotaiStore(value: unknown): value is JotaiStore {
  return (
    record(value) &&
    typeof value.get === "function" &&
    typeof value.set === "function" &&
    typeof value.sub === "function"
  );
}

/**
 * Structurally identifies Jotai v2's `INTERNAL_getBuildingBlocksRev2(store)`
 * without relying on volatile webpack module IDs or minified export names.
 */
export function isJotaiBuildingBlocksGetter(value: unknown): value is JotaiBuildingBlocksGetter {
  if (typeof value !== "function" || value.length !== 1) return false;
  const source = Function.prototype.toString.call(value);
  return (
    source.length < 300 &&
    /^(?:function\b|\()/u.test(source) &&
    source.includes(".get(") &&
    source.includes("[24]") &&
    source.includes("?")
  );
}

export function isJotaiBuildingBlocks(value: unknown): value is JotaiBuildingBlocks {
  return (
    Array.isArray(value) &&
    value.length >= 25 &&
    value[0] instanceof WeakMap &&
    value[1] instanceof WeakMap &&
    value[2] instanceof WeakMap &&
    value[3] instanceof Set &&
    value[4] instanceof Set &&
    value[5] instanceof Set &&
    record(value[6]) &&
    typeof value[12] === "function" &&
    typeof value[13] === "function"
  );
}

/**
 * Guards Codex Desktop's Jotai v2 `storeHooks.f` (flush hook) against synchronous
 * re-entrancy when Maitai `externalSignal` watch callbacks write atoms during a
 * flush. Without this guard, long conversations (~600-2000 turns) recurse once per
 * mounted turn on `reset-commit`, re-walking the outer `changedAtoms` graph at
 * every level (O(N^2) CPU freeze) until V8 throws `Maximum call stack size exceeded`.
 *
 * While the flush hook is draining:
 * - Nested `storeHooks.f()` calls return immediately so the outer Set loop drains
 *   iteratively at stack depth 1.
 * - Outer `changedAtoms` are stashed and writes made during the wave are captured
 *   via `storeHooks.c` (after Jotai/Maitai's own per-atom change listeners run)
 *   into `waveChanged`, keeping `changedAtoms` empty so per-callback `recompute`
 *   and `flush` calls are O(1) no-ops.
 * - After each wave drains, `recomputeInvalidatedAtoms` runs once for the entire
 *   wave; if that queues follow-up watch callbacks, the loop runs the next wave
 *   iteratively before restoring all changed atoms for Jotai's outer subscriber pass.
 */
export function installJotaiFlushGuard(
  store: JotaiStore,
  buildingBlocks: JotaiBuildingBlocks,
): (() => void) | null {
  const changedAtoms = buildingBlocks[3];
  const storeHooks = buildingBlocks[6];
  const recomputeInvalidatedAtoms = buildingBlocks[13] as RecomputeInvalidatedAtoms;
  const originalF = storeHooks.f;
  const originalC = storeHooks.c;
  if (
    typeof originalF !== "function" ||
    typeof originalF.add !== "function" ||
    typeof originalC !== "function" ||
    typeof originalC.add !== "function"
  )
    return null;
  if (
    Reflect.get(originalF, FLUSH_GUARD_INSTALLED) === true ||
    Reflect.get(originalC, FLUSH_GUARD_INSTALLED) === true
  )
    return () => {};
  const fDescriptor = Object.getOwnPropertyDescriptor(storeHooks, "f");
  const cDescriptor = Object.getOwnPropertyDescriptor(storeHooks, "c");
  if (!fDescriptor?.writable || !cDescriptor?.writable) return null;

  let flushing = false;
  let recomputing = false;
  let sawRecomputeChange = false;
  let deferredChanged: Set<unknown> | null = null;

  const wrappedC: JotaiChangeHook = Object.assign(
    function (this: unknown, atom: unknown): void {
      originalC.call(this, atom);
      if (flushing && deferredChanged) {
        if (changedAtoms.has(atom)) {
          deferredChanged.add(atom);
          changedAtoms.delete(atom);
        }
      } else if (recomputing) {
        sawRecomputeChange = true;
      }
    },
    { add: originalC.add.bind(originalC) },
  );
  Reflect.set(wrappedC, FLUSH_GUARD_INSTALLED, true);

  const wrappedF: JotaiFlushHook = Object.assign(
    function (this: unknown): void {
      if (flushing || recomputing) return;
      const stashed = new Set<unknown>(changedAtoms);
      changedAtoms.clear();
      const errors: unknown[] = [];
      try {
        for (let wave = 0; wave < MAX_FLUSH_WAVES; wave += 1) {
          const waveChanged = new Set<unknown>();
          deferredChanged = waveChanged;
          flushing = true;
          try {
            originalF.call(this);
          } catch (error) {
            errors.push(error);
          } finally {
            flushing = false;
            deferredChanged = null;
          }
          if (waveChanged.size === 0) break;
          for (const atom of waveChanged) changedAtoms.add(atom);
          sawRecomputeChange = false;
          recomputing = true;
          try {
            recomputeInvalidatedAtoms(buildingBlocks, store);
          } catch (error) {
            errors.push(error);
            break;
          } finally {
            recomputing = false;
          }
          for (const atom of changedAtoms) stashed.add(atom);
          changedAtoms.clear();
          if (!sawRecomputeChange) break;
          if (wave + 1 === MAX_FLUSH_WAVES) {
            errors.push(new RangeError("Maximum Jotai flush waves exceeded"));
          }
        }
      } finally {
        flushing = false;
        recomputing = false;
        if (deferredChanged) {
          for (const atom of deferredChanged) changedAtoms.add(atom);
          deferredChanged = null;
        }
        for (const atom of stashed) changedAtoms.add(atom);
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors);
    },
    { add: originalF.add.bind(originalF) },
  );
  Reflect.set(wrappedF, FLUSH_GUARD_INSTALLED, true);

  storeHooks.c = wrappedC;
  storeHooks.f = wrappedF;
  return () => {
    if (storeHooks.f === wrappedF) storeHooks.f = originalF;
    if (storeHooks.c === wrappedC) storeHooks.c = originalC;
  };
}

export interface InstallRendererJotaiFlushGuardOptions {
  importModule?: (url: string) => Promise<Record<string, unknown>>;
}

export function installRendererJotaiFlushGuard(
  ownerWindow: Window,
  options?: InstallRendererJotaiFlushGuardOptions,
): () => void {
  if (!ownerWindow || !ownerWindow.document || !ownerWindow.location) return () => {};
  let disposed = false;
  let pending = false;
  let scheduled = false;
  let restore: (() => void) | null = null;
  let cachedGetter: JotaiBuildingBlocksGetter | null = null;
  let lastFailedCatalog: unknown;
  let observer: MutationObserver | null = null;

  const stopListening = (): void => {
    if (typeof ownerWindow.removeEventListener === "function") {
      ownerWindow.removeEventListener("load", scheduleRefresh);
      ownerWindow.removeEventListener(NATIVE_MODULE_CATALOG_UPDATED_EVENT, scheduleRefresh);
    }
    observer?.disconnect();
    observer = null;
  };

  const readStore = (): JotaiStore | null => {
    try {
      const scope = readRendererAppScope(ownerWindow.document);
      const store = scope && record(scope.node) ? scope.node.store : null;
      return isJotaiStore(store) ? store : null;
    } catch {
      return null;
    }
  };

  const tryAttach = (store: JotaiStore, getter: JotaiBuildingBlocksGetter): boolean => {
    try {
      const bb = getter(store);
      if (!isJotaiBuildingBlocks(bb)) return false;
      const cleanup = installJotaiFlushGuard(store, bb);
      if (!cleanup) return false;
      restore = cleanup;
      stopListening();
      return true;
    } catch {
      return false;
    }
  };

  const refresh = (): void => {
    if (disposed || pending || restore) return;
    const store = readStore();
    if (!store) return;
    if (cachedGetter) {
      tryAttach(store, cachedGetter);
      return;
    }
    const catalog: unknown = Reflect.get(ownerWindow, "__codexhostLoadedModulesV1");
    if (catalog !== undefined) {
      if (
        !record(catalog) ||
        catalog.complete !== true ||
        catalog.documentUrl !== ownerWindow.location.href ||
        catalog === lastFailedCatalog
      )
        return;
    } else if (ownerWindow.document.readyState !== "complete") {
      return;
    }

    pending = true;
    void loadCodexNativeServices(ownerWindow, isJotaiBuildingBlocksGetter, options?.importModule)
      .then((getter) => {
        if (disposed || restore) return;
        if (!getter) {
          lastFailedCatalog = catalog;
          return;
        }
        cachedGetter = getter;
        const currentStore = readStore();
        if (currentStore) tryAttach(currentStore, getter);
      })
      .catch(() => {
        // Catalog may have been republished mid-scan; retry on the next refresh.
      })
      .finally(() => {
        pending = false;
        if (
          !disposed &&
          !restore &&
          Reflect.get(ownerWindow, "__codexhostLoadedModulesV1") !== catalog
        )
          scheduleRefresh();
      });
  };

  const scheduleRefresh = (): void => {
    if (disposed || restore || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      refresh();
    });
  };

  if (typeof ownerWindow.addEventListener === "function") {
    ownerWindow.addEventListener("load", scheduleRefresh, { once: true });
    ownerWindow.addEventListener(NATIVE_MODULE_CATALOG_UPDATED_EVENT, scheduleRefresh);
  }
  const windowObserver = Reflect.get(ownerWindow, "MutationObserver");
  const Observer =
    typeof windowObserver === "function"
      ? (windowObserver as typeof MutationObserver)
      : typeof globalThis.MutationObserver === "function"
        ? globalThis.MutationObserver
        : null;
  if (Observer && ownerWindow.document.documentElement) {
    const nextObserver = new Observer(scheduleRefresh);
    observer = nextObserver;
    nextObserver.observe(ownerWindow.document.documentElement, { childList: true, subtree: true });
  }
  refresh();

  return () => {
    disposed = true;
    stopListening();
    restore?.();
    restore = null;
  };
}

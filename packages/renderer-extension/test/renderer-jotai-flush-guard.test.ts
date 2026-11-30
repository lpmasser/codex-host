import { NATIVE_MODULE_CATALOG_UPDATED_EVENT } from "@codexhost/desktop-control/renderer-bindings";
import { describe, expect, it, vi } from "vitest";
import {
  installJotaiFlushGuard,
  installRendererJotaiFlushGuard,
  isJotaiBuildingBlocks,
  isJotaiBuildingBlocksGetter,
  type JotaiBuildingBlocks,
  type JotaiChangeHook,
  type JotaiFlushHook,
  type JotaiStore,
  type JotaiStoreHooks,
} from "../src/renderer-jotai-flush-guard.js";

/**
 * Minimal faithful model of Jotai v2 + Maitai's watch flush loop:
 * - `storeHooks.c` runs wildcard listeners then per-atom listeners.
 * - `storeHooks.f` runs Maitai's Set-draining effect loop.
 * - `flushPending` invokes `storeHooks.f()` BEFORE `changedAtoms.clear()`.
 * - Each `externalSignal` watch writes its own atom via an onMount setter that
 *   synchronously calls `recomputeInvalidatedAtoms` + `flushPending`, which
 *   re-enters `storeHooks.f()` in unguarded Jotai/Maitai.
 */
function createJotaiMaitaiFixture() {
  const atomStateMap = new WeakMap<object, { v: unknown; n: number }>();
  const mountedMap = new WeakMap<object, { l: Set<() => void> }>();
  const invalidatedAtoms = new WeakMap<object, number>();
  const changedAtoms = new Set<unknown>();
  const mountCallbacks = new Set<() => void>();
  const unmountCallbacks = new Set<() => void>();

  const makeChangeHook = (): JotaiChangeHook => {
    const sentinel = {};
    const map = new WeakMap<object, Set<(atom?: unknown) => void>>();
    const invoke = ((atom: unknown) => {
      map.get(sentinel)?.forEach((cb) => cb(atom));
      if (atom && typeof atom === "object") map.get(atom)?.forEach((cb) => cb());
    }) as JotaiChangeHook;
    invoke.add = (atom: unknown, cb: (atom?: unknown) => void) => {
      const key = (atom && typeof atom === "object" ? atom : sentinel) as object;
      let set = map.get(key);
      if (!set) {
        set = new Set();
        map.set(key, set);
      }
      set.add(cb);
      return () => {
        set.delete(cb);
        if (set.size === 0) map.delete(key);
      };
    };
    return invoke;
  };

  const makeFlushHook = (): JotaiFlushHook => {
    const set = new Set<() => void>();
    const invoke = (() => {
      set.forEach((cb) => cb());
    }) as JotaiFlushHook;
    invoke.add = (cb: () => void) => {
      set.add(cb);
      return () => {
        set.delete(cb);
      };
    };
    return invoke;
  };

  const storeHooks: JotaiStoreHooks = {
    c: makeChangeHook(),
    f: makeFlushHook(),
  };

  const effectQueue = new Set<() => void>();
  storeHooks.f!.add(() => {
    let errors: unknown[] | undefined;
    for (const run of effectQueue) {
      effectQueue.delete(run);
      try {
        run();
      } catch (error) {
        (errors ??= []).push(error);
      }
    }
    if (errors) throw new AggregateError(errors);
  });

  // Track recompute dependents: upstreamAtom -> derivedAtoms[]
  const dependents = new Map<object, Array<{ atom: object; read: () => unknown }>>();
  let recomputeCalls = 0;
  let recomputeGraphSteps = 0;
  let maxFlushDepth = 0;
  let currentFlushDepth = 0;

  const getState = (atom: object) => {
    let state = atomStateMap.get(atom);
    if (!state) {
      state = { v: undefined, n: 0 };
      atomStateMap.set(atom, state);
    }
    return state;
  };

  const writeRaw = (atom: object, value: unknown) => {
    const state = getState(atom);
    if (!Object.is(state.v, value)) {
      state.v = value;
      state.n += 1;
      changedAtoms.add(atom);
      storeHooks.c?.(atom);
    }
  };

  const recomputeInvalidatedAtoms = () => {
    if (changedAtoms.size === 0) return;
    recomputeCalls += 1;
    // BFS over dependents of all currently-changed atoms (like Jotai `C`)
    const visited = new Set<object>();
    const queue = [...changedAtoms] as object[];
    for (let i = 0; i < queue.length; i += 1) {
      const source = queue[i]!;
      const deps = dependents.get(source);
      if (!deps) continue;
      for (const dep of deps) {
        recomputeGraphSteps += 1;
        if (visited.has(dep.atom)) continue;
        visited.add(dep.atom);
        const state = getState(dep.atom);
        const nextVal = dep.read();
        if (!Object.is(state.v, nextVal)) {
          state.v = nextVal;
          state.n += 1;
          changedAtoms.add(dep.atom);
          storeHooks.c?.(dep.atom);
          queue.push(dep.atom);
        }
      }
    }
  };

  const flushPending = () => {
    if (!storeHooks.f && !changedAtoms.size && !mountCallbacks.size && !unmountCallbacks.size)
      return;
    currentFlushDepth += 1;
    if (currentFlushDepth > maxFlushDepth) maxFlushDepth = currentFlushDepth;
    const errors: unknown[] = [];
    const run = (fn: () => void) => {
      try {
        fn();
      } catch (error) {
        errors.push(error);
      }
    };
    try {
      do {
        if (storeHooks.f) run(storeHooks.f);
        const listeners = new Set<() => void>();
        for (const atom of changedAtoms) {
          const mounted = atom && typeof atom === "object" ? mountedMap.get(atom) : undefined;
          if (mounted) for (const l of mounted.l) listeners.add(l);
        }
        changedAtoms.clear();
        for (const cb of mountCallbacks) listeners.add(cb);
        mountCallbacks.clear();
        for (const cb of unmountCallbacks) listeners.add(cb);
        unmountCallbacks.clear();
        for (const cb of listeners) run(cb);
        if (changedAtoms.size) recomputeInvalidatedAtoms();
      } while (changedAtoms.size || mountCallbacks.size || unmountCallbacks.size);
    } finally {
      currentFlushDepth -= 1;
    }
    if (errors.length) throw new AggregateError(errors);
  };

  const store: JotaiStore = {
    get(atom) {
      return getState(atom as object).v;
    },
    set(atom, value) {
      writeRaw(atom as object, value);
      recomputeInvalidatedAtoms();
      flushPending();
    },
    sub(atom, listener) {
      const obj = atom as object;
      let mounted = mountedMap.get(obj);
      if (!mounted) {
        mounted = { l: new Set() };
        mountedMap.set(obj, mounted);
      }
      mounted.l.add(listener);
      return () => {
        mounted.l.delete(listener);
      };
    },
  };

  // Jotai v2 29-element building blocks layout
  const buildingBlocks = Object.freeze([
    atomStateMap, // 0
    mountedMap, // 1
    invalidatedAtoms, // 2
    changedAtoms, // 3
    mountCallbacks, // 4
    unmountCallbacks, // 5
    storeHooks, // 6
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    flushPending, // 12
    recomputeInvalidatedAtoms, // 13
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined, // 24 (enhancer)
    new WeakMap(),
    undefined,
    undefined,
    [0],
  ]) as unknown as JotaiBuildingBlocks;

  const addDerived = (upstreams: object[], read: () => unknown, target?: object) => {
    const atom = target ?? { kind: "derived" };
    for (const up of upstreams) {
      let list = dependents.get(up);
      if (!list) {
        list = [];
        dependents.set(up, list);
      }
      list.push({ atom, read });
    }
    return atom;
  };

  /** Registers a Maitai-style watch effect `g` triggered whenever `upstream` changes. */
  const addWatch = (upstream: object, callback: () => void) => {
    const g = { kind: "watch" };
    let rev = 0;
    addDerived([upstream], () => ++rev, g);
    // Replicate XNFm's exact per-atom `_.c.add(g, () => { changedAtoms.delete(g); effectQueue.add(R); })`
    storeHooks.c!.add(g, () => {
      changedAtoms.delete(g);
      effectQueue.add(callback);
    });
    return g;
  };

  return {
    store,
    buildingBlocks,
    storeHooks,
    changedAtoms,
    addDerived,
    addWatch,
    onMountSetter: (atom: object) => (value: unknown) => {
      writeRaw(atom, value);
      recomputeInvalidatedAtoms();
      flushPending();
    },
    stats: () => ({ recomputeCalls, recomputeGraphSteps, maxFlushDepth }),
    resetStats: () => {
      recomputeCalls = 0;
      recomputeGraphSteps = 0;
      maxFlushDepth = 0;
    },
  };
}

describe("Jotai flush re-entrancy guard", () => {
  it("prevents stack overflow and O(N^2) recomputation when thousands of watches write atoms during flush", () => {
    // 1. Prove the unguarded fixture reproduces the exact stack-overflow / O(N^2) bug
    const unguarded = createJotaiMaitaiFixture();
    const statusUnguarded = { name: "q" };
    const turnCount = 2200;
    const unguardedTurnAtoms: object[] = [];
    for (let i = 0; i < turnCount; i += 1) {
      const turnAtom = { turn: i };
      unguardedTurnAtoms.push(turnAtom);
      const setTurn = unguarded.onMountSetter(turnAtom);
      unguarded.addWatch(statusUnguarded, () => {
        setTurn({ status: unguarded.store.get(statusUnguarded), turn: i });
      });
    }
    expect(() => unguarded.store.set(statusUnguarded, "ready")).toThrow();
    expect(unguarded.stats().maxFlushDepth).toBeGreaterThan(200);

    // 2. With the guard installed on an identical 2200-turn graph + global aggregate derived atom
    const guarded = createJotaiMaitaiFixture();
    expect(isJotaiBuildingBlocks(guarded.buildingBlocks)).toBe(true);
    const dispose = installJotaiFlushGuard(guarded.store, guarded.buildingBlocks);
    expect(dispose).not.toBeNull();

    const status = { name: "q" };
    const turnAtoms: object[] = [];
    const notifiedTurns: number[] = [];
    for (let i = 0; i < turnCount; i += 1) {
      const turnAtom = { turn: i };
      turnAtoms.push(turnAtom);
      const setTurn = guarded.onMountSetter(turnAtom);
      guarded.addWatch(status, () => {
        setTurn({ status: guarded.store.get(status), turn: i });
      });
      guarded.store.sub(turnAtom, () => notifiedTurns.push(i));
    }
    let aggregateComputations = 0;
    const aggregate = guarded.addDerived(turnAtoms, () => {
      aggregateComputations += 1;
      return turnAtoms.length;
    });
    const statusNotified = vi.fn();
    const aggregateNotified = vi.fn();
    guarded.store.sub(status, statusNotified);
    guarded.store.sub(aggregate, aggregateNotified);

    guarded.store.set(status, "ready");

    // Stack depth stays constant O(1) (1 outer flushPending + 1 guarded no-op re-entry), aggregate computes ONCE
    expect(guarded.stats().maxFlushDepth).toBe(2);
    expect(aggregateComputations).toBe(1);
    expect(guarded.stats().recomputeCalls).toBe(2); // 1 for `q`, 1 batched pass for all 2200 turn atoms
    expect(notifiedTurns).toHaveLength(turnCount);
    expect(statusNotified).toHaveBeenCalledTimes(1);
    expect(aggregateNotified).toHaveBeenCalledTimes(1);
    expect(guarded.store.get(turnAtoms[turnCount - 1]!)).toEqual({
      status: "ready",
      turn: turnCount - 1,
    });
    expect(guarded.changedAtoms.size).toBe(0);

    dispose?.();
  });

  it("drains multi-wave cascading watches iteratively and preserves read-after-write visibility", () => {
    const f = createJotaiMaitaiFixture();
    const dispose = installJotaiFlushGuard(f.store, f.buildingBlocks)!;

    const a = { name: "a" };
    const b = { name: "b" };
    const c = { name: "c" };
    const setB = f.onMountSetter(b);
    const setC = f.onMountSetter(c);
    const observedOrder: string[] = [];

    f.addWatch(a, () => {
      observedOrder.push("wave1:a->b");
      setB("from-a");
    });
    // Same-wave sibling reads `b` written earlier in the wave
    f.addWatch(a, () => {
      observedOrder.push(`wave1:read-b=${String(f.store.get(b))}`);
    });
    // Second-wave watch triggered by `b`
    f.addWatch(b, () => {
      observedOrder.push(`wave2:b->c(${String(f.store.get(b))})`);
      setC("from-b");
    });

    const cListener = vi.fn();
    f.store.sub(c, cListener);

    f.store.set(a, "go");

    expect(observedOrder).toEqual(["wave1:a->b", "wave1:read-b=from-a", "wave2:b->c(from-a)"]);
    expect(f.store.get(c)).toBe("from-b");
    expect(cListener).toHaveBeenCalledTimes(1);
    expect(f.stats().maxFlushDepth).toBe(2);
    expect(f.changedAtoms.size).toBe(0);

    dispose();
  });

  it("propagates watch errors and still notifies stashed/written atoms without getting stuck", () => {
    const f = createJotaiMaitaiFixture();
    const dispose = installJotaiFlushGuard(f.store, f.buildingBlocks)!;

    const trigger = { name: "trigger" };
    const okAtom = { name: "ok" };
    const setOk = f.onMountSetter(okAtom);
    f.addWatch(trigger, () => {
      setOk("written");
    });
    f.addWatch(trigger, () => {
      throw new Error("watch-boom");
    });
    const okListener = vi.fn();
    f.store.sub(okAtom, okListener);

    expect(() => f.store.set(trigger, 1)).toThrow(AggregateError);
    expect(okListener).toHaveBeenCalledTimes(1);
    expect(f.changedAtoms.size).toBe(0);

    // Store remains usable after error
    const nextListener = vi.fn();
    f.store.sub(okAtom, nextListener);
    f.store.set(okAtom, "recovered");
    expect(nextListener).toHaveBeenCalledTimes(1);

    dispose();
  });

  it("is idempotent and restores original hooks cleanly on dispose", () => {
    const f = createJotaiMaitaiFixture();
    const originalF = f.storeHooks.f;
    const originalC = f.storeHooks.c;

    const dispose1 = installJotaiFlushGuard(f.store, f.buildingBlocks)!;
    const wrappedF = f.storeHooks.f;
    const wrappedC = f.storeHooks.c;
    expect(wrappedF).not.toBe(originalF);
    expect(wrappedC).not.toBe(originalC);

    // Installing a second time is a safe no-op
    const dispose2 = installJotaiFlushGuard(f.store, f.buildingBlocks)!;
    expect(f.storeHooks.f).toBe(wrappedF);
    expect(f.storeHooks.c).toBe(wrappedC);
    dispose2();
    expect(f.storeHooks.f).toBe(wrappedF);

    dispose1();
    expect(f.storeHooks.f).toBe(originalF);
    expect(f.storeHooks.c).toBe(originalC);
  });

  it("matches Jotai v2 INTERNAL_getBuildingBlocksRev2 structurally", () => {
    const map = new WeakMap<object, unknown[]>();
    const minified = new Function(
      "y",
      "return function(e){let t=y.get(e),n=t[24];return n?n(t,e):t}",
    )(map);
    const unminified = new Function(
      "buildingBlocksMap",
      "return function INTERNAL_getBuildingBlocksRev2(store){const bb=buildingBlocksMap.get(store);const enhance=bb[24];return enhance?enhance(bb,store):bb}",
    )(map);
    const unrelated = (x: unknown) => x;

    expect(isJotaiBuildingBlocksGetter(minified)).toBe(true);
    expect(isJotaiBuildingBlocksGetter(unminified)).toBe(true);
    expect(isJotaiBuildingBlocksGetter(unrelated)).toBe(false);
  });

  it("degrades safely when ownerWindow lacks document and attaches after delayed catalog publication", async () => {
    // Missing document (mirrors minimal test stubs in renderer-binding-probe-host-catalog.test.ts)
    const bareWindow = {} as Window;
    const noopDispose = installRendererJotaiFlushGuard(bareWindow);
    expect(() => noopDispose()).not.toThrow();

    // Delayed catalog publication + mounted AppScope fiber
    const f = createJotaiMaitaiFixture();
    const originalF = f.storeHooks.f;
    const bbMap = new WeakMap<object, unknown>([[f.store, f.buildingBlocks]]);
    const getter = new Function(
      "y",
      "return function(e){let t=y.get(e),n=t[24];return n?n(t,e):t}",
    )(bbMap);

    const target = new EventTarget();
    const appScopeHandle = {
      node: { parent: null, familyBindings: new Map(), store: f.store },
      chain: {},
      scope: {},
      get: () => undefined,
      set: () => undefined,
      watch: () => () => {},
    };
    const fakeFiber = {
      return: null,
      memoizedState: { next: null, memoizedState: { current: appScopeHandle } },
    };
    const fakeMain: Record<string, unknown> = { __reactFiber$test: fakeFiber };
    const fakeWindow: Record<string, unknown> = {
      location: { href: "app://-/index.html" },
      document: {
        readyState: "loading",
        documentElement: null,
        querySelectorAll: (selector: string) => (selector === "main" ? [fakeMain] : []),
      },
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
    };

    const importModule = vi.fn(async () => ({
      __webpack_require__: Object.assign(() => undefined, {
        c: {
          HkKI: {
            exports: Object.defineProperties(
              {},
              {
                h7: { enumerable: true, configurable: false, value: getter },
              },
            ),
          },
        },
      }),
    }));

    const dispose = installRendererJotaiFlushGuard(fakeWindow as unknown as Window, {
      importModule,
    });
    expect(f.storeHooks.f).toBe(originalF);

    // Publish catalog and dispatch event
    fakeWindow.__codexhostLoadedModulesV1 = Object.freeze({
      owner: "test",
      documentUrl: "app://-/index.html",
      complete: true,
      urls: Object.freeze(["app://-/assets/entry.js"]),
    });
    target.dispatchEvent(new Event(NATIVE_MODULE_CATALOG_UPDATED_EVENT));

    await vi.waitFor(() => {
      expect(f.storeHooks.f).not.toBe(originalF);
    });
    expect(importModule).toHaveBeenCalledTimes(1);

    dispose();
    expect(f.storeHooks.f).toBe(originalF);
  });
});

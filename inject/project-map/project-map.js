/**
 * Cognigy Project-Map — main class.
 *
 * Self-contained `EventTarget` subclass that owns all per-project state
 * (flows + nodes, extension specs, LLMs incl. connection-test blobs,
 * project connections, issue list). Mirrors the Python `CognigyProjectMap`
 * in `cognigy_copilot_code/cognigy_project_map.py` in behaviour and in
 * persistence shape, adapted to the browser:
 *
 *   - API access goes through `apiClient` (built by `api-client.js`); the
 *     bearer token + base URL come from `setApiContext(...)`.
 *   - No persistence: every page load re-reads the whole project from the
 *     API. An earlier IndexedDB cache gated reloads on `lastChanged` and
 *     served stale nodes (phantom "missing node reference" issues); `init()`
 *     purges those legacy entries via `storage`.
 *   - Issue detection uses the pure-function helpers in `issues.js`.
 *   - Structured execution-order JSON is built by `structured-json.js`.
 *
 * The class never touches the DOM and knows nothing about the
 * fetch / XHR / monaco wiring — `naming/state.js` calls into the
 * `handle*FromIntercept` hooks, and `flow-code/editor.js` consumes events
 * from the map.
 *
 * Lifecycle:
 *   - Constructor is cheap, sets up empty caches.
 *   - `setApiContext({ bearerToken, baseUrl })` is called as soon as the
 *     UI hands us credentials; the first such call auto-fires `init()`.
 *   - `init()` does a full `_syncFromApi` and then `_loadExtensions` /
 *     `_loadLlms` / `_loadConnections`. Issues stay empty until it finished.
 *   - UI mutations that arrive while a sync runs are remembered and the
 *     affected flows are re-fetched once the sync result is in place.
 *
 * Events (all `CustomEvent`):
 *   - `init-started`, `init-finished` (detail: { durationMs })
 *   - `flows-changed`, `chart-changed` (detail: { flowId })
 *   - `extensions-changed`, `llms-changed`, `connections-changed`
 *   - `issues-changed` (detail: { issues, currentFlowId })
 *   - `load-progress` (detail: { stage, done, total })
 *   - `load-problems-changed` (detail: { stages, flows }) — see `loadProblems`
 *   - `error` (detail: { stage, error })
 */
(function ccpProjectMapClassModule() {
  const CCP = (window.__CCP__ = window.__CCP__ || {});
  const pm = (CCP.projectMap = CCP.projectMap || {});

  if (pm.CognigyProjectMap) {
    return;
  }

  const constants = pm.constants;
  const issuesMod = pm.issues;
  const StructuredJsonCtor = pm.CognigyFlowNodesInExecutionOrder;
  if (!constants || !issuesMod || !StructuredJsonCtor) {
    console.warn(
      "[CCP project-map] dependencies missing (constants/issues/structured-json) — module will be a no-op"
    );
    return;
  }

  const LOG_PREFIX = "[CCP project-map]";

  // The API client caps in-flight requests globally; these only bound how
  // many flows / nodes are queued at once.
  const FLOW_FETCH_CONCURRENCY = 4;
  const NODE_FETCH_CONCURRENCY = 8;
  const EXTENSION_FETCH_CONCURRENCY = 16;
  const LLM_TEST_CONCURRENCY = 16;
  const CONNECTION_FETCH_CONCURRENCY = 16;
  const RECOMPUTE_DEBOUNCE_MS = 220;

  let legacyStoragePurged = false;

  // ---------------------------------------------------------------------
  // Tiny utilities
  // ---------------------------------------------------------------------

  function describeError(e) {
    if (!e) return "unknown error";
    if (e.status) return "HTTP " + e.status;
    return String(e.message || e);
  }

  function isPlainObject(v) {
    return v && typeof v === "object" && !Array.isArray(v);
  }

  function idOf(obj) {
    if (!isPlainObject(obj)) return "";
    return String(obj.id || obj._id || "");
  }

  function referenceIdOf(obj) {
    if (!isPlainObject(obj)) return "";
    return String(obj.reference_id || obj.referenceId || "");
  }

  function lastChangedOf(obj) {
    if (!isPlainObject(obj)) return -1;
    const v = obj.last_changed !== undefined ? obj.last_changed : obj.lastChanged;
    if (v === null || v === undefined) return -1;
    const n = Number(v);
    return Number.isFinite(n) ? n : -1;
  }

  function nextNodeIdOf(n) {
    if (!isPlainObject(n)) return null;
    return n.next_node_id !== undefined ? n.next_node_id : n.nextNodeId;
  }

  function childNodeIdsOf(n) {
    if (!isPlainObject(n)) return [];
    const v = n.child_node_ids !== undefined ? n.child_node_ids : n.childNodeIds;
    return Array.isArray(v) ? v : [];
  }

  // Run `fn(item)` for each entry in `items` with at most `concurrency` calls
  // in flight at once. Returns a Promise resolving to the per-item result
  // array (same order as `items`). Errors are returned as the rejection
  // reason of the corresponding entry rather than aborting the batch.
  function parallelMap(items, fn, concurrency, onEachDone) {
    const list = Array.isArray(items) ? items : [];
    const total = list.length;
    const results = new Array(total);
    let inflight = 0;
    let nextIndex = 0;
    let done = 0;
    return new Promise(function (resolve) {
      if (!total) {
        resolve(results);
        return;
      }
      const limit = Math.max(1, Math.min(concurrency || 1, total));

      function dispatch() {
        while (inflight < limit && nextIndex < total) {
          const i = nextIndex++;
          inflight++;
          Promise.resolve()
            .then(function () {
              return fn(list[i], i);
            })
            .then(
              function (res) {
                results[i] = { ok: true, value: res };
              },
              function (err) {
                results[i] = { ok: false, error: err };
              }
            )
            .then(function () {
              inflight--;
              done++;
              if (typeof onEachDone === "function") {
                try {
                  onEachDone(done, total);
                } catch (_) {}
              }
              if (done >= total) {
                resolve(results);
              } else {
                dispatch();
              }
            });
        }
      }
      dispatch();
    });
  }

  // ---------------------------------------------------------------------
  // Chart / node helpers
  // ---------------------------------------------------------------------

  function relationsMapFromChart(chartData) {
    const relations = Array.isArray(chartData && chartData.relations)
      ? chartData.relations
      : Array.isArray(chartData && chartData.edges)
        ? chartData.edges
        : [];
    const map = new Map();
    for (let i = 0; i < relations.length; i++) {
      const rel = relations[i];
      if (!isPlainObject(rel)) continue;
      const parent = String(
        rel.node ||
          rel.parent ||
          rel.parentId ||
          rel.parentNodeId ||
          rel.source ||
          rel.from ||
          rel.nodeId ||
          ""
      );
      if (!parent) continue;
      const nextRaw =
        rel.next !== undefined
          ? rel.next
          : rel.nextNodeId !== undefined
            ? rel.nextNodeId
            : rel.next_node_id !== undefined
              ? rel.next_node_id
              : null;
      let children = Array.isArray(rel.children)
        ? rel.children
        : Array.isArray(rel.childNodes)
          ? rel.childNodes
          : Array.isArray(rel.childNodeIds)
            ? rel.childNodeIds
            : Array.isArray(rel.child_node_ids)
              ? rel.child_node_ids
              : Array.isArray(rel.targets)
                ? rel.targets
                : Array.isArray(rel.to)
                  ? rel.to
                  : [];
      if (!children.length) {
        const single = rel.child || rel.target;
        if (single) children = [single];
      }
      map.set(parent, {
        next: nextRaw ? String(nextRaw) : null,
        children: children.map(String).filter(Boolean),
      });
    }
    return map;
  }

  function mergeTopologyIntoNode(node, relationMap) {
    if (!isPlainObject(node)) return node;
    const nid = idOf(node);
    const top = nid ? relationMap.get(nid) : null;
    if (top) {
      node.next_node_id = top.next || null;
      node.nextNodeId = top.next || null;
      node.child_node_ids = (top.children || []).slice();
      node.childNodeIds = (top.children || []).slice();
    } else {
      node.next_node_id = null;
      node.nextNodeId = null;
      node.child_node_ids = [];
      node.childNodeIds = [];
    }
    return node;
  }

  function mergeNodeDetail(summary, detail) {
    const out = Object.assign({}, isPlainObject(summary) ? summary : {});
    if (isPlainObject(detail)) {
      Object.keys(detail).forEach(function (k) {
        out[k] = detail[k];
      });
    }
    return out;
  }

  function buildChartEntryFromMergedNodes(nodes, relations) {
    const out = {
      nodes: Array.isArray(nodes) ? nodes : [],
      relations: relations || [],
      nodesById: new Map(),
      nodesByRefId: new Map(),
      parentByChildId: new Map(),
    };
    for (let i = 0; i < out.nodes.length; i++) {
      const n = out.nodes[i];
      if (!isPlainObject(n)) continue;
      const id = idOf(n);
      const ref = referenceIdOf(n);
      if (id) out.nodesById.set(id, n);
      if (ref) out.nodesByRefId.set(ref, n);
      const children = childNodeIdsOf(n);
      for (let j = 0; j < children.length; j++) {
        if (children[j]) out.parentByChildId.set(String(children[j]), id);
      }
    }
    return out;
  }

  // ---------------------------------------------------------------------
  // CognigyProjectMap class
  // ---------------------------------------------------------------------

  class CognigyProjectMap extends EventTarget {
    constructor(options) {
      super();
      const opts = options || {};
      this._projectId = String(opts.projectId || "");
      this._apiClient = opts.apiClient || null;
      this._storage = opts.storage || null;
      this._log = opts.log || function () {};
      this._silenceUnknownNodeTypeWarnings = Boolean(opts.silenceUnknownNodeTypeWarnings);

      this._flows = [];
      this._chartEntries = new Map(); // flowId → chart entry { nodes, nodesById, ... }
      this._extensionSpecs = new Map(); // "ext\x00type" → spec
      this._extensionConnectionDefs = new Map(); // ext → [connection-defs]
      this._llms = [];
      this._connections = [];
      this._connectionsByRef = new Map();

      this._chartFlowRefToId = new Map();
      this._chartFlowIdToRef = new Map();
      this._chartNodeRefToId = new Map();
      this._chartNodeIdToRef = new Map();

      this._issues = [];
      this._currentFlowId = "";
      this._initialized = false;
      this._initPromise = null;
      this._generation = 0; // bumped on project switch; stale loads drop their results

      // Flows touched by UI mutations while `_syncFromApi` runs; re-fetched
      // after the sync result replaced `_flows`.
      this._syncDepth = 0;
      this._dirtyDuringSync = new Set();

      // What could not be loaded in the last init/reload. Checks that
      // depend on missing data are skipped instead of reporting phantoms.
      this._stageProblems = new Map(); // stage → message
      this._flowProblems = new Map(); // flowId → message

      this._recomputeTimer = null;
      this._suppressRecompute = 0;

      this._apiContext = { bearerToken: "", baseUrl: "" };
    }

    // ----- getters ----------------------------------------------------

    get projectId() {
      return this._projectId;
    }

    get flows() {
      return this._flows.slice();
    }

    get llms() {
      return this._llms.slice();
    }

    get connections() {
      return this._connections.slice();
    }

    get connectionsByReferenceId() {
      return new Map(this._connectionsByRef);
    }

    get extensionSpecs() {
      return new Map(this._extensionSpecs);
    }

    get extensionConnectionDefs() {
      return new Map(this._extensionConnectionDefs);
    }

    get chartFlowReferenceToId() {
      return new Map(this._chartFlowRefToId);
    }

    get chartFlowIdToReference() {
      return new Map(this._chartFlowIdToRef);
    }

    get chartNodeReferenceToId() {
      return new Map(this._chartNodeRefToId);
    }

    get chartNodeIdToReference() {
      return new Map(this._chartNodeIdToRef);
    }

    get issues() {
      return this._issues.slice();
    }

    /** True once the first full load finished (issues are only computed afterwards). */
    get initialized() {
      return this._initialized;
    }

    /** True while `_syncFromApi` is replacing the flow list. */
    get isSyncing() {
      return this._syncDepth > 0;
    }

    /**
     * What the last load could not fetch.
     * @returns {{ stages: Array<{stage: string, message: string}>, flows: Array<{flowId: string, flowName: string, message: string}> }}
     */
    get loadProblems() {
      const self = this;
      const stages = [];
      this._stageProblems.forEach(function (message, stage) {
        stages.push({ stage: stage, message: message });
      });
      const flows = [];
      this._flowProblems.forEach(function (message, flowId) {
        const f = self.getFlow(flowId);
        flows.push({ flowId: flowId, flowName: String((f && f.name) || flowId), message: message });
      });
      return { stages: stages, flows: flows };
    }

    getFlow(flowId) {
      if (!flowId) return null;
      const sid = String(flowId);
      for (let i = 0; i < this._flows.length; i++) {
        if (idOf(this._flows[i]) === sid) return this._flows[i];
      }
      return null;
    }

    getFlowByRefId(flowRefId) {
      if (!flowRefId) return null;
      const sref = String(flowRefId);
      for (let i = 0; i < this._flows.length; i++) {
        if (referenceIdOf(this._flows[i]) === sref) return this._flows[i];
      }
      return null;
    }

    getChartEntry(flowId) {
      if (!flowId) return null;
      return this._chartEntries.get(String(flowId)) || null;
    }

    setCurrentFlowId(flowId) {
      const sid = flowId ? String(flowId) : "";
      if (this._currentFlowId === sid) return;
      this._currentFlowId = sid;
      this._emit("current-flow-changed", { flowId: sid });
      this._scheduleRecompute();
    }

    getCurrentFlowId() {
      return this._currentFlowId;
    }

    setApiContext(ctx) {
      const next = {
        bearerToken: String((ctx && ctx.bearerToken) || ""),
        baseUrl: String((ctx && ctx.baseUrl) || ""),
      };
      const changed =
        next.bearerToken !== this._apiContext.bearerToken || next.baseUrl !== this._apiContext.baseUrl;
      this._apiContext = next;
      if (changed && next.bearerToken && next.baseUrl && this._projectId) {
        if (!this._initialized && !this._initPromise) {
          // Auto-init on first credentials.
          this.init().catch(function () {});
        }
      }
    }

    getApiContext() {
      return Object.assign({}, this._apiContext);
    }

    setProjectId(projectId) {
      const next = String(projectId || "");
      if (next === this._projectId) return;
      this._projectId = next;
      // Loads still running for the previous project see the bumped
      // generation and drop their results instead of writing them here.
      this._generation++;
      this._initialized = false;
      this._initPromise = null;
      this._flows = [];
      this._chartEntries.clear();
      this._extensionSpecs.clear();
      this._extensionConnectionDefs.clear();
      this._llms = [];
      this._connections = [];
      this._connectionsByRef.clear();
      this._chartFlowRefToId.clear();
      this._chartFlowIdToRef.clear();
      this._chartNodeRefToId.clear();
      this._chartNodeIdToRef.clear();
      this._issues = [];
      this._dirtyDuringSync.clear();
      this._stageProblems.clear();
      this._flowProblems.clear();
      if (next && this._apiContext.bearerToken && this._apiContext.baseUrl) {
        this.init().catch(function () {});
      }
    }

    // ----- emit helper ------------------------------------------------

    _emit(eventName, detail) {
      try {
        this.dispatchEvent(new CustomEvent(eventName, { detail: detail || {} }));
      } catch (e) {
        // EventTarget swallows handler errors; we still warn so they
        // don't disappear silently.
        console.warn(LOG_PREFIX, "dispatch failed", eventName, e);
      }
    }

    _emitProgress(stage, done, total) {
      this._emit("load-progress", { stage, done, total });
    }

    _emitLoadProblems() {
      this._emit("load-problems-changed", this.loadProblems);
    }

    // ----- init / reload ---------------------------------------------

    init() {
      if (this._initPromise) return this._initPromise;
      const map = this;
      const gen = this._generation;
      const t0 = performance.now();
      map._emit("init-started", { projectId: map._projectId });
      map._purgeLegacyStorage();
      this._initPromise = (async function () {
        await map._loadAll();
        if (gen !== map._generation) return;
        map._initialized = true;
        map._scheduleRecompute(0);
        map._emitProgress("done", 1, 1);
        map._emit("init-finished", { durationMs: performance.now() - t0 });
      })();
      return this._initPromise;
    }

    /** Always a full reload; `opts` is accepted for backwards compatibility. */
    async reload() {
      const gen = this._generation;
      this._emit("init-started", { projectId: this._projectId, isReload: true });
      const t0 = performance.now();
      await this._loadAll();
      if (gen !== this._generation) return;
      this._initialized = true;
      this._scheduleRecompute(0);
      this._emit("init-finished", {
        isReload: true,
        durationMs: performance.now() - t0,
      });
    }

    /** Full project load. Stage failures are recorded, never thrown. */
    async _loadAll() {
      const map = this;
      this._stageProblems.clear();
      this._flowProblems.clear();
      await this._runStage("sync", function () {
        return map._syncFromApi({ force: true });
      });
      await this._runStage("extensions", function () {
        return map._loadExtensions();
      });
      await this._runStage("llms", function () {
        return map._loadLlms();
      });
      await this._runStage("connections", function () {
        return map._loadConnections();
      });
      this._emitLoadProblems();
    }

    async _runStage(stage, run) {
      const gen = this._generation;
      try {
        await run();
        if (gen === this._generation) this._stageProblems.delete(stage);
        return true;
      } catch (e) {
        if (gen !== this._generation) return false;
        this._stageProblems.set(stage, describeError(e));
        this._emit("error", { stage, error: e });
        console.warn(LOG_PREFIX, stage + " failed", e);
        return false;
      }
    }

    async reloadFlow(flowId, opts) {
      if (!flowId || !this._apiClient) return null;
      const o = opts || {};
      const sid = String(flowId);
      const gen = this._generation;
      // A running sync replaces `_flows` with what it fetched earlier;
      // re-apply this flow once that happened.
      if (this._syncDepth > 0) this._dirtyDuringSync.add(sid);
      try {
        const flowObj = await this._apiClient.getFlow(sid);
        if (!flowObj) return null;
        const before = this.getFlow(sid);
        const apiLc = lastChangedOf(flowObj);
        const cachedLc = lastChangedOf(before);
        const record = Object.assign({}, flowObj);
        if (o.force || before === null || apiLc > cachedLc) {
          record.nodes = o.chartOnly
            ? await this._loadChartNodesForFlowId(sid)
            : await this._loadNodesForFlowId(sid);
        } else {
          record.nodes = (before && before.nodes && before.nodes.slice()) || [];
        }
        if (gen !== this._generation) return null;
        // Look the index up after the awaits: `_flows` may have been replaced.
        const idx = this._flows.findIndex(function (f) {
          return idOf(f) === sid;
        });
        if (idx < 0) this._flows.push(record);
        else this._flows[idx] = record;
        this._sortFlows();
        this._rebuildChartReferenceMaps();
        const chart = buildChartEntryFromMergedNodes(record.nodes, []);
        this._chartEntries.set(sid, chart);
        this._emit("chart-changed", { flowId: sid });
        this._emit("flows-changed", {});
        this._emitLoadProblems();
        this._scheduleRecompute();
        return record;
      } catch (e) {
        if (gen === this._generation && this.getFlow(sid)) {
          this._flowProblems.set(sid, describeError(e));
          this._emitLoadProblems();
        }
        this._emit("error", { stage: "reloadFlow", error: e, flowId: sid });
        console.warn(LOG_PREFIX, "reloadFlow failed", flowId, e);
        return null;
      }
    }

    async reloadNode(flowId, nodeId) {
      if (!flowId || !nodeId || !this._apiClient) return null;
      const sid = String(flowId);
      const nidStr = String(nodeId);
      const gen = this._generation;
      if (this._syncDepth > 0) this._dirtyDuringSync.add(sid);
      try {
        const chart = await this._apiClient.getChart(sid);
        const relMap = relationsMapFromChart(chart);
        const detailed = await this._apiClient.getNode(sid, nidStr);
        if (!detailed) return null;
        let flowFresh = null;
        try {
          flowFresh = await this._apiClient.getFlow(sid);
        } catch (_) {}
        if (gen !== this._generation) return null;
        mergeTopologyIntoNode(detailed, relMap);
        const rec = this.getFlow(sid);
        if (rec) {
          const nodes = rec.nodes || [];
          let found = false;
          for (let i = 0; i < nodes.length; i++) {
            if (idOf(nodes[i]) === nidStr) {
              nodes[i] = detailed;
              found = true;
              break;
            }
          }
          if (!found) nodes.push(detailed);
          rec.nodes = nodes;
          const chartEntry = buildChartEntryFromMergedNodes(nodes, []);
          this._chartEntries.set(sid, chartEntry);
          if (flowFresh) {
            Object.keys(flowFresh).forEach(function (k) {
              if (k !== "nodes") rec[k] = flowFresh[k];
            });
          }
        }
        this._sortFlows();
        this._rebuildChartReferenceMaps();
        this._emit("chart-changed", { flowId: sid });
        this._scheduleRecompute();
        return detailed;
      } catch (e) {
        this._emit("error", { stage: "reloadNode", error: e, flowId: sid, nodeId: nidStr });
        return null;
      }
    }

    async reloadExtensions() {
      const map = this;
      await this._runStage("extensions", function () {
        return map._loadExtensions();
      });
      this._emitLoadProblems();
      this._scheduleRecompute();
    }

    async reloadLlms() {
      const map = this;
      await this._runStage("llms", function () {
        return map._loadLlms();
      });
      this._emitLoadProblems();
      this._scheduleRecompute();
    }

    async reloadConnections() {
      const map = this;
      await this._runStage("connections", function () {
        return map._loadConnections();
      });
      this._emitLoadProblems();
      this._scheduleRecompute();
    }

    // ----- legacy storage ---------------------------------------------

    /** Drop project maps an earlier version cached in IndexedDB (once per page). */
    _purgeLegacyStorage() {
      if (legacyStoragePurged) return;
      if (!this._storage || typeof this._storage.clearProjectMaps !== "function") return;
      legacyStoragePurged = true;
      this._storage.clearProjectMaps().catch(function (e) {
        console.warn(LOG_PREFIX, "purging legacy project-map cache failed", e);
      });
    }

    // ----- sync / load helpers ---------------------------------------

    _sortFlows() {
      const big = Math.pow(2, 31);
      this._flows.sort(function (a, b) {
        const av = lastChangedOf(a);
        const bv = lastChangedOf(b);
        const aKey = av < 0 ? big : av;
        const bKey = bv < 0 ? big : bv;
        return aKey - bKey;
      });
    }

    _rebuildChartReferenceMaps() {
      const fr2i = new Map();
      const fi2r = new Map();
      const nr2i = new Map();
      const ni2r = new Map();
      for (let i = 0; i < this._flows.length; i++) {
        const fd = this._flows[i];
        const fid = idOf(fd);
        const fr = referenceIdOf(fd);
        if (fid && fr) {
          fr2i.set(fr, fid);
          fi2r.set(fid, fr);
        }
        const nodes = Array.isArray(fd.nodes) ? fd.nodes : [];
        for (let j = 0; j < nodes.length; j++) {
          const n = nodes[j];
          const nid = idOf(n);
          const nr = referenceIdOf(n);
          if (nid && nr) {
            nr2i.set(nr, nid);
            ni2r.set(nid, nr);
          }
        }
      }
      this._chartFlowRefToId = fr2i;
      this._chartFlowIdToRef = fi2r;
      this._chartNodeRefToId = nr2i;
      this._chartNodeIdToRef = ni2r;
    }

    async _loadChartNodesForFlowId(flowId) {
      if (!this._apiClient || !flowId) return [];
      const sid = String(flowId);
      const chart = await this._apiClient.getChart(sid);
      if (!chart) return [];
      const summaries = Array.isArray(chart.nodes) ? chart.nodes : [];
      if (!summaries.length) return [];
      const relMap = relationsMapFromChart(chart);
      const out = [];
      for (let i = 0; i < summaries.length; i++) {
        const summary = summaries[i];
        if (!summary) continue;
        const merged = mergeNodeDetail(summary, null);
        mergeTopologyIntoNode(merged, relMap);
        out.push(merged);
      }
      return out;
    }

    /**
     * Chart + one detail GET per node. Nodes whose detail GET fails keep
     * only the chart summary (no `config`) and the flow is recorded in
     * `loadProblems`; config-based checks skip such nodes.
     */
    async _loadNodesForFlowId(flowId) {
      if (!this._apiClient || !flowId) return [];
      const sid = String(flowId);
      const gen = this._generation;
      const chart = await this._apiClient.getChart(sid);
      const summaries = chart && Array.isArray(chart.nodes) ? chart.nodes : [];
      const relMap = relationsMapFromChart(chart || {});
      const map = this;
      let failed = 0;
      let lastError = null;
      const results = await parallelMap(
        summaries,
        async function (summary) {
          const nid = idOf(summary);
          if (!nid) return null;
          let detail = null;
          try {
            detail = await map._apiClient.getNode(sid, nid);
          } catch (e) {
            failed++;
            lastError = e;
            map._log("getNode failed", sid, nid, e);
          }
          const merged = mergeNodeDetail(summary, detail);
          mergeTopologyIntoNode(merged, relMap);
          return merged;
        },
        NODE_FETCH_CONCURRENCY,
        function (done, total) {
          map._emitProgress("flow-nodes:" + sid, done, total);
        }
      );
      if (gen === this._generation) {
        if (failed) {
          this._flowProblems.set(
            sid,
            failed +
              " of " +
              summaries.length +
              " node details could not be loaded (" +
              describeError(lastError) +
              ")"
          );
        } else {
          this._flowProblems.delete(sid);
        }
      }
      const out = [];
      for (let i = 0; i < results.length; i++) {
        const r = results[i];
        if (r && r.ok && r.value) out.push(r.value);
      }
      return out;
    }

    /**
     * Replace the flow list with what the API returns. Flows changed by UI
     * mutations meanwhile are re-fetched afterwards (see `_dirtyDuringSync`).
     */
    async _syncFromApi(opts) {
      if (!this._apiClient || !this._projectId) return;
      const gen = this._generation;
      this._syncDepth++;
      let ok = false;
      try {
        await this._syncFlowsFromApi(!!(opts && opts.force), gen);
        ok = true;
      } finally {
        this._syncDepth--;
        // On failure `_flows` was not replaced, so the mutations already
        // landed in the live list and need no re-fetch.
        if (!ok && this._syncDepth === 0) this._dirtyDuringSync.clear();
      }
      if (gen !== this._generation || this._syncDepth > 0) return;
      const dirty = Array.from(this._dirtyDuringSync);
      this._dirtyDuringSync.clear();
      if (!dirty.length) return;
      const map = this;
      await Promise.all(
        dirty.map(function (flowId) {
          return map.reloadFlow(flowId, { force: true });
        })
      );
    }

    async _syncFlowsFromApi(force, gen) {
      this._emitProgress("flows-list", 0, 1);
      const flowList = await this._apiClient.listFlows(this._projectId);
      this._emitProgress("flows-list", 1, 1);
      if (!Array.isArray(flowList)) return;
      this._emit("load-progress", {
        stage: "flows-enumerated",
        done: 0,
        total: flowList.length,
        flows: flowList.map(function (f) {
          return { id: idOf(f), name: String(f.name || idOf(f) || "") };
        }),
      });

      const cachedById = new Map();
      for (let i = 0; i < this._flows.length; i++) {
        const id = idOf(this._flows[i]);
        if (id) cachedById.set(id, this._flows[i]);
      }

      const toReload = [];
      const merged = [];
      for (let i = 0; i < flowList.length; i++) {
        const fo = flowList[i];
        const fid = idOf(fo);
        if (!fid) continue;
        const cached = cachedById.get(fid);
        const apiLc = lastChangedOf(fo);
        const cachedLc = lastChangedOf(cached);
        const record = Object.assign({}, fo);
        if (force || !cached || apiLc > cachedLc) {
          toReload.push({ flow: record, id: fid });
          record.nodes = []; // placeholder, filled below
        } else {
          record.nodes = Array.isArray(cached.nodes) ? cached.nodes.slice() : [];
        }
        merged.push(record);
      }

      // Fetch nodes for the flows that need reload (concurrent, capped).
      const map = this;
      if (toReload.length) {
        const concurrency = Math.min(FLOW_FETCH_CONCURRENCY, toReload.length);
        const results = await parallelMap(
          toReload,
          async function (entry) {
            return map._loadNodesForFlowId(entry.id);
          },
          concurrency,
          function (done, total) {
            map._emitProgress("flows-load", done, total);
          }
        );
        if (gen !== this._generation) return;
        for (let i = 0; i < toReload.length; i++) {
          const r = results[i];
          if (r && r.ok) {
            toReload[i].flow.nodes = r.value || [];
          } else {
            // Chart GET failed: an empty node list makes reference checks
            // into this flow treat it as "not indexed" and skip.
            toReload[i].flow.nodes = [];
            this._flowProblems.set(toReload[i].id, describeError(r && r.error));
            this._log("loadNodesForFlowId failed", toReload[i].id, r && r.error);
          }
        }
      }
      if (gen !== this._generation) return;

      this._flows = merged;
      this._sortFlows();
      this._rebuildChartReferenceMaps();
      // Refresh chart-entry caches from merged nodes.
      this._chartEntries.clear();
      for (let i = 0; i < this._flows.length; i++) {
        const f = this._flows[i];
        const id = idOf(f);
        if (!id) continue;
        this._chartEntries.set(id, buildChartEntryFromMergedNodes(f.nodes || [], []));
      }
      this._emit("flows-changed", {});
    }

    async _loadExtensions() {
      if (!this._apiClient || !this._projectId) return;
      const gen = this._generation;
      this._emitProgress("extensions-list", 0, 1);
      const items = await this._apiClient.listExtensions(this._projectId);
      this._emitProgress("extensions-list", 1, 1);
      if (gen !== this._generation) return;
      if (!Array.isArray(items) || !items.length) {
        this._extensionSpecs.clear();
        this._extensionConnectionDefs.clear();
        this._emit("extensions-changed", {});
        return;
      }
      const map = this;
      let failed = 0;
      let lastError = null;
      const results = await parallelMap(
        items,
        async function (item) {
          const id = idOf(item);
          if (!id) return null;
          try {
            return await map._apiClient.getExtension(id);
          } catch (e) {
            failed++;
            lastError = e;
            map._log("getExtension failed", id, e);
            return null;
          }
        },
        EXTENSION_FETCH_CONCURRENCY,
        function (done, total) {
          map._emitProgress("extensions", done, total);
        }
      );
      if (gen !== this._generation) return;

      const specs = new Map();
      const connDefs = new Map();
      for (let i = 0; i < results.length; i++) {
        const r = results[i];
        if (!r || !r.ok || !r.value) continue;
        const ext = r.value;
        const extName = String(ext.name || "").trim();
        if (!extName) continue;
        const rawNodes = Array.isArray(ext.nodes) ? ext.nodes : [];
        const rawConnections = Array.isArray(ext.connections) ? ext.connections : [];
        if (rawConnections.length) {
          connDefs.set(
            extName,
            rawConnections.map(function (c) {
              return Object.assign({}, c);
            })
          );
        }
        for (let j = 0; j < rawNodes.length; j++) {
          const raw = rawNodes[j];
          if (!raw || typeof raw !== "object") continue;
          /* Python port (ExtensionNodeSpec.from_api): child types come from
             `dependencies.children` first, falling back to
             `constraints.placement.children.whitelist`. The legacy
             `childTypes` / `child_types` fields the API never emits, so they
             are kept only as a last-resort safety net. */
          const deps = raw.dependencies && typeof raw.dependencies === "object" ? raw.dependencies : {};
          const depChildren = Array.isArray(deps.children) ? deps.children : [];
          const constraints = raw.constraints && typeof raw.constraints === "object" ? raw.constraints : {};
          const placement =
            constraints.placement && typeof constraints.placement === "object" ? constraints.placement : {};
          const placementChildren =
            placement.children && typeof placement.children === "object" ? placement.children : {};
          const whitelist = Array.isArray(placementChildren.whitelist) ? placementChildren.whitelist : [];
          let childTypes = depChildren.length ? depChildren.slice() : whitelist.slice();
          if (!childTypes.length) {
            if (Array.isArray(raw.childTypes)) childTypes = raw.childTypes.slice();
            else if (Array.isArray(raw.child_types)) childTypes = raw.child_types.slice();
          }
          childTypes = childTypes.map(function (t) {
            return String(t);
          });
          const spec = {
            extension: extName,
            type: String(raw.type || ""),
            parent_type:
              raw.parentType !== undefined
                ? raw.parentType
                : raw.parent_type !== undefined
                  ? raw.parent_type
                  : null,
            child_types: childTypes,
            fields: Array.isArray(raw.fields) ? raw.fields : [],
            summary: raw.summary || "",
            default_label: raw.defaultLabel || raw.default_label || "",
          };
          if (!spec.type) continue;
          const key = extName + "\x00" + spec.type;
          specs.set(key, spec);
        }
      }
      this._extensionSpecs = specs;
      this._extensionConnectionDefs = connDefs;
      this._emit("extensions-changed", {});
      if (failed) {
        // Recorded as a stage problem by `_runStage`; extension checks are
        // skipped so missing specs don't show up as unregistered node types.
        throw new Error(
          failed +
            " of " +
            items.length +
            " extensions could not be loaded (" +
            describeError(lastError) +
            ")"
        );
      }
    }

    async _loadLlms() {
      if (!this._apiClient || !this._projectId) return;
      const gen = this._generation;
      this._emitProgress("llms-list", 0, 1);
      const items = await this._apiClient.listLlms(this._projectId);
      this._emitProgress("llms-list", 1, 1);
      if (gen !== this._generation) return;
      if (!Array.isArray(items) || !items.length) {
        this._llms = [];
        this._emit("llms-changed", {});
        return;
      }
      const llmDicts = items.map(function (it) {
        return Object.assign({}, it);
      });
      const byId = new Map();
      for (let i = 0; i < llmDicts.length; i++) {
        const id = idOf(llmDicts[i]);
        if (id) byId.set(id, llmDicts[i]);
      }
      const map = this;
      const ids = [];
      for (let i = 0; i < items.length; i++) {
        const id = idOf(items[i]);
        if (id) ids.push(id);
      }
      const tests = await parallelMap(
        ids,
        async function (llmId) {
          try {
            const res = await map._apiClient.testLlm(llmId);
            return {
              is_credentials_valid:
                res && res.isCredentialsValid !== undefined
                  ? res.isCredentialsValid
                  : res && res.is_credentials_valid !== undefined
                    ? res.is_credentials_valid
                    : null,
              msg: res && (res.msg !== undefined ? res.msg : null),
              msg_err: res && (res.msgErr !== undefined ? res.msgErr : res.msg_err),
              error: null,
            };
          } catch (e) {
            return {
              is_credentials_valid: null,
              msg: null,
              msg_err: null,
              error: String((e && e.message) || e),
            };
          }
        },
        LLM_TEST_CONCURRENCY,
        function (done, total) {
          map._emitProgress("llm-tests", done, total);
        }
      );
      if (gen !== this._generation) return;
      for (let i = 0; i < ids.length; i++) {
        const r = tests[i];
        const target = byId.get(ids[i]);
        if (target) {
          target.connection_test =
            r && r.ok
              ? r.value
              : {
                  is_credentials_valid: null,
                  msg: null,
                  msg_err: null,
                  error: r && r.error ? String((r.error && r.error.message) || r.error) : null,
                };
        }
      }
      this._llms = llmDicts;
      this._emit("llms-changed", {});
    }

    async _loadConnections() {
      if (!this._apiClient || !this._projectId) return;
      const gen = this._generation;
      this._emitProgress("connections-list", 0, 1);
      const items = await this._apiClient.listConnections(this._projectId);
      this._emitProgress("connections-list", 1, 1);
      if (gen !== this._generation) return;
      if (!Array.isArray(items) || !items.length) {
        this._connections = [];
        this._connectionsByRef.clear();
        this._emit("connections-changed", {});
        return;
      }
      const map = this;
      const results = await parallelMap(
        items,
        async function (it) {
          const id = idOf(it);
          if (!id) return it;
          try {
            const detail = await map._apiClient.getConnection(id);
            return Object.assign({}, it, detail);
          } catch (e) {
            map._log("getConnection failed", id, e);
            return it;
          }
        },
        CONNECTION_FETCH_CONCURRENCY,
        function (done, total) {
          map._emitProgress("connections", done, total);
        }
      );
      if (gen !== this._generation) return;
      const fetched = [];
      const byRef = new Map();
      for (let i = 0; i < results.length; i++) {
        const r = results[i];
        if (r && r.ok && r.value) {
          fetched.push(r.value);
          const ref = referenceIdOf(r.value);
          if (ref) byRef.set(ref, r.value);
        }
      }
      this._connections = fetched;
      this._connectionsByRef = byRef;
      this._emit("connections-changed", {});
    }

    // ----- intercept hooks -------------------------------------------

    /**
     * Merge a flow list the Cognigy UI fetched. Only additive: the UI may
     * request a single page or a filtered list, so flows missing from it
     * are kept. A flow whose `lastChanged` moved is re-fetched as a whole —
     * metadata and nodes are never mixed from different points in time.
     */
    handleFlowsListResponse(items) {
      if (!Array.isArray(items)) return;
      if (!this._initialized || this._syncDepth > 0) {
        // The running (or upcoming) init fetches its own complete list.
        if (!this._initialized && !this._initPromise && this._apiContext.bearerToken) {
          this.init().catch(function () {});
        }
        return;
      }
      const known = new Map();
      for (let i = 0; i < this._flows.length; i++) {
        const id = idOf(this._flows[i]);
        if (id) known.set(id, i);
      }
      const toReload = [];
      let added = false;
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const id = idOf(it);
        if (!id) continue;
        if (!known.has(id)) {
          // New flow: metadata now, nodes via reloadFlow below.
          this._flows.push(Object.assign({}, it, { nodes: [] }));
          known.set(id, this._flows.length - 1);
          toReload.push(id);
          added = true;
        } else if (lastChangedOf(it) > lastChangedOf(this._flows[known.get(id)])) {
          toReload.push(id);
        }
      }
      if (added) {
        this._sortFlows();
        this._rebuildChartReferenceMaps();
        this._emit("flows-changed", {});
        this._scheduleRecompute();
      }
      const map = this;
      toReload.forEach(function (id) {
        map.reloadFlow(id, { force: true }).catch(function () {});
      });
    }

    handleChartResponse(flowId, chartData) {
      if (!flowId || !chartData || typeof chartData !== "object") return;
      const sid = String(flowId);
      const summaries = Array.isArray(chartData.nodes) ? chartData.nodes : [];
      const relMap = relationsMapFromChart(chartData);
      // Carry over detailed nodes from the existing flow if present.
      const existing = this.getFlow(sid);
      const existingById = new Map();
      if (existing && Array.isArray(existing.nodes)) {
        for (let i = 0; i < existing.nodes.length; i++) {
          const n = existing.nodes[i];
          const id = idOf(n);
          if (id) existingById.set(id, n);
        }
      }
      const merged = [];
      const needsDetail = [];
      for (let i = 0; i < summaries.length; i++) {
        const s = summaries[i];
        const id = idOf(s);
        if (!id) continue;
        const prior = existingById.get(id);
        const mergedNode = mergeNodeDetail(prior || {}, s);
        mergeTopologyIntoNode(mergedNode, relMap);
        merged.push(mergedNode);
        // Heuristic: chart summaries lack `config`; if so we still want
        // a detail fetch in the background to feed issue detection.
        if (!prior || prior.config === undefined) {
          needsDetail.push({ nodeId: id, index: merged.length - 1 });
        }
      }

      if (existing) {
        existing.nodes = merged;
      } else {
        const flowRecord = { _id: sid, id: sid, nodes: merged };
        this._flows.push(flowRecord);
        this._sortFlows();
      }
      this._rebuildChartReferenceMaps();
      this._chartEntries.set(sid, buildChartEntryFromMergedNodes(merged, chartData.relations || []));
      this._emit("chart-changed", { flowId: sid });

      // A running sync fetches every node detail anyway and then replaces
      // this record, so skip the duplicate detail GETs.
      if (needsDetail.length && this._apiClient && this._syncDepth === 0) {
        this._fetchMissingNodeDetails(sid, needsDetail);
      } else {
        this._scheduleRecompute();
      }
    }

    _fetchMissingNodeDetails(flowId, list) {
      const map = this;
      const sid = String(flowId);
      const gen = this._generation;
      let failed = 0;
      let lastError = null;
      // Don't block; fire-and-forget.
      parallelMap(
        list,
        async function (entry) {
          try {
            const detail = await map._apiClient.getNode(sid, entry.nodeId);
            if (!detail || gen !== map._generation) return null;
            const flow = map.getFlow(sid);
            if (!flow || !Array.isArray(flow.nodes)) return null;
            for (let i = 0; i < flow.nodes.length; i++) {
              if (idOf(flow.nodes[i]) === entry.nodeId) {
                const cur = flow.nodes[i];
                const updated = Object.assign({}, cur);
                Object.keys(detail).forEach(function (k) {
                  if (k === "next_node_id" || k === "child_node_ids") return;
                  if (k === "nextNodeId" || k === "childNodeIds") return;
                  updated[k] = detail[k];
                });
                flow.nodes[i] = updated;
                break;
              }
            }
            return detail;
          } catch (e) {
            failed++;
            lastError = e;
            return null;
          }
        },
        NODE_FETCH_CONCURRENCY,
        function (done, total) {
          map._emitProgress("flow-nodes:" + sid, done, total);
        }
      ).then(function () {
        if (gen !== map._generation) return;
        const chart = map.getFlow(sid);
        if (chart && Array.isArray(chart.nodes)) {
          map._chartEntries.set(sid, buildChartEntryFromMergedNodes(chart.nodes, []));
        }
        const hadProblem = map._flowProblems.has(sid);
        if (failed) {
          map._flowProblems.set(
            sid,
            failed + " node details could not be loaded (" + describeError(lastError) + ")"
          );
        } else {
          map._flowProblems.delete(sid);
        }
        if (failed || hadProblem) map._emitLoadProblems();
        map._scheduleRecompute();
      });
    }

    handleNodeCreatedFromIntercept(flowId, node) {
      this._upsertNode(flowId, node, { source: "create" });
    }

    handleNodePatchedFromIntercept(flowId, node) {
      this._upsertNode(flowId, node, { source: "patch" });
    }

    handleNodeDeletedFromIntercept(flowId, nodeId) {
      if (!flowId || !nodeId) return;
      const sid = String(flowId);
      const nidStr = String(nodeId);
      const flow = this.getFlow(sid);
      if (flow && Array.isArray(flow.nodes)) {
        flow.nodes = flow.nodes.filter(function (n) {
          return idOf(n) !== nidStr;
        });
        this._chartEntries.set(sid, buildChartEntryFromMergedNodes(flow.nodes, []));
      }
      this._rebuildChartReferenceMaps();
      this._emit("chart-changed", { flowId: sid });
      this._scheduleRecompute();
      // Force-reload for topology updates after a delete (next/children
      // pointers on sibling nodes will have shifted). During a sync this
      // also marks the flow for a re-fetch after the sync.
      if (this._apiClient) {
        this.reloadFlow(sid, { force: true }).catch(function () {});
      }
    }

    _upsertNode(flowId, node, opts) {
      if (!flowId || !isPlainObject(node)) return;
      const sid = String(flowId);
      const nid = idOf(node);
      if (!nid) return;
      // The sync may have fetched this flow before the mutation.
      if (this._syncDepth > 0) this._dirtyDuringSync.add(sid);
      let flow = this.getFlow(sid);
      if (!flow) {
        flow = { _id: sid, id: sid, nodes: [] };
        this._flows.push(flow);
      }
      const nodes = Array.isArray(flow.nodes) ? flow.nodes : (flow.nodes = []);
      let found = false;
      for (let i = 0; i < nodes.length; i++) {
        if (idOf(nodes[i]) === nid) {
          const updated = Object.assign({}, nodes[i]);
          Object.keys(node).forEach(function (k) {
            updated[k] = node[k];
          });
          nodes[i] = updated;
          found = true;
          break;
        }
      }
      if (!found) {
        const fresh = Object.assign({}, node);
        if (!Array.isArray(fresh.child_node_ids)) fresh.child_node_ids = [];
        if (fresh.next_node_id === undefined) fresh.next_node_id = null;
        nodes.push(fresh);
      }
      this._chartEntries.set(sid, buildChartEntryFromMergedNodes(nodes, []));
      this._rebuildChartReferenceMaps();
      this._emit("chart-changed", { flowId: sid });
      this._scheduleRecompute();
    }

    // ----- issue detection / structured JSON -------------------------

    /**
     * Empty until the first full load finished: before that, node lists are
     * incomplete and every check would risk phantom findings. Checks whose
     * input failed to load are skipped (see `loadProblems`).
     */
    findFlowNodeIssues() {
      if (!this._initialized) return [];
      const self = this;
      return issuesMod.scanProject({
        flows: this._flows,
        llms: this._llms,
        connections: this._connections,
        connectionsByRef: this._connectionsByRef,
        extensionSpecs: this._extensionSpecs,
        chartEntriesByFlowId: this._chartEntries,
        skipChecks: {
          extensions: this._stageProblems.has("extensions"),
          llms: this._stageProblems.has("llms"),
          connections: this._stageProblems.has("connections"),
        },
        getChartCacheEntry: function (flowId) {
          const local = self.getChartEntry(flowId);
          if (local && local.nodesByRefId && local.nodesByRefId.size > 0) {
            return local;
          }
          try {
            const namingApi = window.__CCP__ && window.__CCP__.namingApi;
            if (namingApi && typeof namingApi.getChartCacheEntry === "function") {
              const namingEntry = namingApi.getChartCacheEntry(flowId);
              if (namingEntry) return namingEntry;
            }
          } catch (_) {}
          return local;
        },
        isFlowNodesIndexReady: function (flow) {
          const nodes = flow && flow.nodes;
          if (Array.isArray(nodes) && nodes.length > 0) return true;
          const fid = idOf(flow);
          if (!fid) return false;
          const chart = self.getChartEntry(fid);
          if (chart && chart.nodesByRefId && chart.nodesByRefId.size > 0) return true;
          if (chart && chart.nodesById && chart.nodesById.size > 0) return true;
          try {
            const namingApi = window.__CCP__ && window.__CCP__.namingApi;
            if (namingApi && typeof namingApi.getChartCacheEntry === "function") {
              const namingEntry = namingApi.getChartCacheEntry(fid);
              if (namingEntry && namingEntry.nodesByRefId && namingEntry.nodesByRefId.size > 0) {
                return true;
              }
              if (namingEntry && namingEntry.nodesById && namingEntry.nodesById.size > 0) {
                return true;
              }
            }
          } catch (_) {}
          return false;
        },
        projectIndexReady: this._initialized,
      });
    }

    flowToStructuredJson(flowIdOrFlow, options) {
      const opts = options || {};
      let flow = null;
      if (typeof flowIdOrFlow === "string") {
        flow = this.getFlow(flowIdOrFlow);
        if (!flow) {
          const chart = this.getChartEntry(flowIdOrFlow);
          if (chart && Array.isArray(chart.nodes) && chart.nodes.length) {
            flow = {
              _id: String(flowIdOrFlow),
              id: String(flowIdOrFlow),
              nodes: chart.nodes,
            };
          }
        }
      } else if (isPlainObject(flowIdOrFlow)) {
        flow = flowIdOrFlow;
      }
      if (!flow) {
        throw new Error("Unknown flow: " + String(flowIdOrFlow));
      }
      const nodes = Array.isArray(flow.nodes) ? flow.nodes : [];
      const fid = idOf(flow);
      const fname = String(flow.name || "").trim();
      const flowCtx = fname ? "'" + fname + "' (id=" + fid + ")" : fid;
      const silence =
        opts.silenceUnknownNodeTypeWarnings === undefined
          ? this._silenceUnknownNodeTypeWarnings
          : Boolean(opts.silenceUnknownNodeTypeWarnings);
      const allowUnreachable =
        opts.allowUnreachableNodes === undefined ? true : Boolean(opts.allowUnreachableNodes);
      const builder = new StructuredJsonCtor({
        nodes,
        extensionSpecs: this._extensionSpecs,
        flowReferenceToId: this._chartFlowRefToId,
        nodeReferenceToId: this._chartNodeRefToId,
        flowContext: flowCtx,
        silenceUnknownNodeTypeWarnings: silence,
        allowUnreachableNodes: allowUnreachable,
      });
      return builder.build();
    }

    // ----- debounced recompute ---------------------------------------

    _scheduleRecompute(debounceMs) {
      if (this._suppressRecompute > 0) return;
      const ms = debounceMs === undefined ? RECOMPUTE_DEBOUNCE_MS : Number(debounceMs);
      if (this._recomputeTimer) clearTimeout(this._recomputeTimer);
      const self = this;
      this._recomputeTimer = setTimeout(function () {
        self._recomputeTimer = null;
        try {
          const issues = self.findFlowNodeIssues();
          self._issues = issues;
          self._emit("issues-changed", {
            issues,
            currentFlowId: self._currentFlowId,
          });
        } catch (e) {
          self._emit("error", { stage: "issues", error: e });
        }
      }, ms);
    }
  }

  pm.parallelMap = parallelMap;
  pm.CognigyProjectMap = CognigyProjectMap;
})();

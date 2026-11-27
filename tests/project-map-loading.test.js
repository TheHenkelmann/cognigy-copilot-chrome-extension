import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression tests for phantom issues after a page reload: stale cache,
 * partial loads, UI responses racing the init sync, project switches.
 */

async function loadProjectMapModules() {
  window.__CCP__ = {};
  for (const mod of [
    "../inject/project-map/node-constants.js",
    "../inject/project-map/issues.js",
    "../inject/project-map/structured-json.js",
    "../inject/project-map/project-map.js",
  ]) {
    vi.resetModules();
    await import(/* @vite-ignore */ mod);
  }
  return window.__CCP__.projectMap;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise(function (res, rej) {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function httpError(status) {
  const err = new Error("HTTP " + status);
  err.status = status;
  return err;
}

/**
 * Two flows: "Main" has a goTo into "Target"'s node `target-node-ref`.
 * `nodesByFlow` holds the server-side node details (with config).
 */
function makeProject() {
  const flows = [
    { _id: "flow-main", referenceId: "main-ref", name: "Main", lastChanged: 100 },
    { _id: "flow-target", referenceId: "target-ref", name: "Target", lastChanged: 100 },
  ];
  const nodesByFlow = {
    "flow-main": [
      {
        _id: "main-start",
        referenceId: "main-start-ref",
        type: "start",
        label: "Start",
        config: {},
      },
      {
        _id: "main-goto",
        referenceId: "main-goto-ref",
        type: "goTo",
        label: "GT_target",
        config: { flowNode: { flow: "target-ref", node: "target-node-ref" } },
      },
    ],
    "flow-target": [
      {
        _id: "target-start",
        referenceId: "target-start-ref",
        type: "start",
        label: "Start",
        config: {},
      },
      {
        _id: "target-node",
        referenceId: "target-node-ref",
        type: "say",
        label: "Say hello",
        config: { say: { text: ["hello"] } },
      },
    ],
  };
  return { flows, nodesByFlow };
}

function chartFor(nodes) {
  return {
    nodes: nodes.map(function (n) {
      return { _id: n._id, referenceId: n.referenceId, type: n.type, label: n.label };
    }),
    relations: nodes.map(function (n, i) {
      return { node: n._id, next: i + 1 < nodes.length ? nodes[i + 1]._id : null, children: [] };
    }),
  };
}

function makeApiClient(project, overrides) {
  const o = overrides || {};
  const client = {
    listFlows: vi.fn(async function () {
      return project.flows.map(function (f) {
        return Object.assign({}, f);
      });
    }),
    getFlow: vi.fn(async function (flowId) {
      const f = project.flows.find(function (x) {
        return x._id === flowId;
      });
      if (!f) throw httpError(404);
      return Object.assign({}, f);
    }),
    getChart: vi.fn(async function (flowId) {
      return chartFor(project.nodesByFlow[flowId] || []);
    }),
    getNode: vi.fn(async function (flowId, nodeId) {
      const n = (project.nodesByFlow[flowId] || []).find(function (x) {
        return x._id === nodeId;
      });
      if (!n) throw httpError(404);
      return JSON.parse(JSON.stringify(n));
    }),
    listExtensions: vi.fn(async function () {
      return [];
    }),
    getExtension: vi.fn(),
    listLlms: vi.fn(async function () {
      return [];
    }),
    testLlm: vi.fn(),
    listConnections: vi.fn(async function () {
      return [];
    }),
    getConnection: vi.fn(),
  };
  return Object.assign(client, o);
}

function makeMap(pm, apiClient, storage) {
  return new pm.CognigyProjectMap({
    projectId: "project-1",
    apiClient: apiClient,
    storage: storage || null,
  });
}

function issueTypes(map) {
  return map.findFlowNodeIssues().map(function (i) {
    return i.type;
  });
}

describe("project-map loading", () => {
  let pm;
  let project;

  beforeEach(async () => {
    pm = await loadProjectMapModules();
    project = makeProject();
  });

  it("reports no issues before the first full load finished", async () => {
    // While init waits for Target's chart, the UI shows Main and the user
    // edits the goTo: Main has a configured goTo, Target is not loaded yet.
    const chartGate = deferred();
    const api = makeApiClient(project, {
      getChart: vi.fn(async function (flowId) {
        if (flowId === "flow-target") await chartGate.promise;
        return chartFor(project.nodesByFlow[flowId]);
      }),
    });
    const map = makeMap(pm, api);
    const done = map.init();
    await vi.waitFor(() => expect(map.isSyncing).toBe(true));
    map.handleChartResponse("flow-main", chartFor(project.nodesByFlow["flow-main"]));
    map.handleNodePatchedFromIntercept("flow-main", project.nodesByFlow["flow-main"][1]);
    // Extensions load after the flows: mid-init every extension node looks unregistered.
    map.handleNodeCreatedFromIntercept("flow-main", {
      _id: "main-ext",
      referenceId: "main-ext-ref",
      type: "myNode",
      extension: "my-extension",
      label: "Ext",
      config: {},
    });
    expect(map.getFlow("flow-main").nodes.some((n) => n.config && n.config.flowNode)).toBe(true);
    expect(map.initialized).toBe(false);
    expect(map.findFlowNodeIssues()).toEqual([]);

    chartGate.resolve();
    await done;
    expect(map.initialized).toBe(true);
    expect(map.findFlowNodeIssues()).toEqual([]);
  });

  it("always loads from the API and purges the legacy IndexedDB cache", async () => {
    const storage = { clearProjectMaps: vi.fn(async function () {}) };
    const api = makeApiClient(project);
    const map = makeMap(pm, api, storage);
    await map.init();

    expect(storage.clearProjectMaps).toHaveBeenCalledTimes(1);
    expect(api.getChart).toHaveBeenCalledTimes(2);
    expect(api.getNode).toHaveBeenCalledTimes(4);
    expect(map.getFlow("flow-target").nodes.map((n) => n.referenceId)).toContain("target-node-ref");
  });

  it("ignores a UI flow list that arrives during init (no lastChanged without nodes)", async () => {
    const listGate = deferred();
    const api = makeApiClient(project, {
      listFlows: vi.fn(async function () {
        await listGate.promise;
        return project.flows.map((f) => Object.assign({}, f));
      }),
    });
    const map = makeMap(pm, api);
    const done = map.init();
    // UI sees a newer lastChanged for Target before the sync ran.
    map.handleFlowsListResponse([
      { _id: "flow-target", referenceId: "target-ref", name: "Target", lastChanged: 200 },
    ]);
    expect(map.flows).toEqual([]);

    listGate.resolve();
    await done;
    expect(map.getFlow("flow-target").nodes.length).toBe(2);
    expect(map.findFlowNodeIssues()).toEqual([]);
  });

  it("re-fetches a flow whose lastChanged moved in a later UI flow list, keeps flows missing from it", async () => {
    const api = makeApiClient(project);
    const map = makeMap(pm, api);
    await map.init();

    // A colleague adds a node to Target; the UI fetches a single-page list.
    project.nodesByFlow["flow-target"].push({
      _id: "target-new",
      referenceId: "target-new-ref",
      type: "say",
      label: "New",
      config: { say: { text: ["new"] } },
    });
    project.flows[1].lastChanged = 300;
    map.handleFlowsListResponse([Object.assign({}, project.flows[1])]);

    // Metadata is not merged ahead of the nodes.
    expect(map.getFlow("flow-target").lastChanged).toBe(100);
    await vi.waitFor(() => {
      expect(map.getFlow("flow-target").lastChanged).toBe(300);
    });
    expect(map.getFlow("flow-target").nodes.map((n) => n.referenceId)).toContain("target-new-ref");
    // "Main" was not in the UI list and must survive.
    expect(map.getFlow("flow-main")).not.toBeNull();
    expect(map.findFlowNodeIssues()).toEqual([]);
  });

  it("re-fetches a flow mutated by the UI while the sync was running", async () => {
    // The sync's chart snapshot of Target predates the UI's create.
    const targetChartGate = deferred();
    let targetChartCalls = 0;
    const api = makeApiClient(project, {
      getChart: vi.fn(async function (flowId) {
        const snapshot = chartFor(project.nodesByFlow[flowId]);
        if (flowId === "flow-target" && targetChartCalls++ === 0) await targetChartGate.promise;
        return snapshot;
      }),
    });
    const map = makeMap(pm, api);
    const done = map.init();
    await vi.waitFor(() => expect(targetChartCalls).toBe(1));

    // User creates a node in Target while the sync waits for Target's details.
    const created = {
      _id: "target-created",
      referenceId: "target-created-ref",
      type: "say",
      label: "Created",
      config: { say: { text: ["created"] } },
    };
    project.nodesByFlow["flow-target"].push(created);
    map.handleNodeCreatedFromIntercept("flow-target", created);

    targetChartGate.resolve();
    await done;
    expect(map.getFlow("flow-target").nodes.map((n) => n._id)).toContain("target-created");
  });

  it("records a failed chart GET as a load problem without phantom issues", async () => {
    const api = makeApiClient(project, {
      getChart: vi.fn(async function (flowId) {
        if (flowId === "flow-target") throw httpError(429);
        return chartFor(project.nodesByFlow[flowId]);
      }),
    });
    const map = makeMap(pm, api);
    await map.init();

    expect(map.findFlowNodeIssues()).toEqual([]);
    expect(map.loadProblems.flows).toEqual([
      { flowId: "flow-target", flowName: "Target", message: "HTTP 429" },
    ]);
  });

  it("skips config checks on nodes whose detail GET failed", async () => {
    project.nodesByFlow["flow-main"].push({
      _id: "main-code",
      referenceId: "main-code-ref",
      type: "code",
      label: "Code",
      config: { code: "api.say('hi');" },
    });
    const baseGetNode = makeApiClient(project).getNode;
    const api = makeApiClient(project, {
      getNode: vi.fn(async function (flowId, nodeId) {
        if (nodeId === "main-code") throw httpError(503);
        return baseGetNode(flowId, nodeId);
      }),
    });
    const map = makeMap(pm, api);
    await map.init();

    expect(issueTypes(map)).not.toContain("code_node_empty");
    expect(map.loadProblems.flows[0].flowId).toBe("flow-main");
    expect(map.loadProblems.flows[0].message).toMatch(/1 of 3 node details/);
  });

  it("clears load problems after a successful hard reload", async () => {
    let failChart = true;
    const api = makeApiClient(project, {
      getChart: vi.fn(async function (flowId) {
        if (failChart && flowId === "flow-target") throw httpError(500);
        return chartFor(project.nodesByFlow[flowId]);
      }),
    });
    const map = makeMap(pm, api);
    await map.init();
    expect(map.loadProblems.flows.length).toBe(1);

    failChart = false;
    await map.reload({ force: true });
    expect(map.loadProblems).toEqual({ stages: [], flows: [] });
    expect(map.getFlow("flow-target").nodes.length).toBe(2);
  });

  it("skips LLM checks when the LLM list failed to load", async () => {
    project.nodesByFlow["flow-main"].push({
      _id: "main-llm",
      referenceId: "main-llm-ref",
      type: "aiAgentJob",
      label: "Agent",
      config: { llmProviderReferenceId: "some-llm-ref" },
    });
    const api = makeApiClient(project, {
      listLlms: vi.fn(async function () {
        throw httpError(502);
      }),
    });
    const map = makeMap(pm, api);
    await map.init();

    expect(issueTypes(map).filter((t) => t.startsWith("llm_"))).toEqual([]);
    expect(map.loadProblems.stages).toEqual([{ stage: "llms", message: "HTTP 502" }]);
  });

  it("skips extension checks when an extension detail failed to load", async () => {
    project.nodesByFlow["flow-main"].push({
      _id: "main-ext",
      referenceId: "main-ext-ref",
      type: "myNode",
      extension: "my-extension",
      label: "Ext",
      config: {},
    });
    const api = makeApiClient(project, {
      listExtensions: vi.fn(async function () {
        return [{ _id: "ext-1", name: "my-extension" }];
      }),
      getExtension: vi.fn(async function () {
        throw httpError(500);
      }),
    });
    const map = makeMap(pm, api);
    await map.init();

    expect(issueTypes(map)).not.toContain("extension_node_type_not_registered");
    expect(map.loadProblems.stages[0].stage).toBe("extensions");
  });

  it("drops results of a load that was started for a previous project", async () => {
    const listGate = deferred();
    const staleFlows = [{ _id: "flow-old", referenceId: "old-ref", name: "Old", lastChanged: 1 }];
    let call = 0;
    const api = makeApiClient(project, {
      listFlows: vi.fn(async function () {
        call++;
        if (call === 1) {
          await listGate.promise;
          return staleFlows;
        }
        return project.flows.map((f) => Object.assign({}, f));
      }),
    });
    const map = makeMap(pm, api);
    map.setApiContext({ bearerToken: "Bearer t", baseUrl: "https://x.cognigy.cloud" });
    // init() started by setApiContext for project-1; user switches project.
    map.setProjectId("project-2");
    await map.init();

    listGate.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(map.getFlow("flow-old")).toBeNull();
    expect(map.getFlow("flow-main")).not.toBeNull();
  });
});

describe("issues on nodes without loaded config", () => {
  let issuesMod;

  beforeEach(async () => {
    const pm = await loadProjectMapModules();
    issuesMod = pm.issues;
  });

  function scan(flows, extra) {
    return issuesMod.scanProject(
      Object.assign(
        {
          flows: flows,
          llms: [],
          connections: [],
          connectionsByRef: new Map(),
          extensionSpecs: new Map(),
        },
        extra || {}
      )
    );
  }

  it("does not treat a missing config as an empty one", () => {
    const flow = {
      id: "f",
      name: "F",
      nodes: [
        { id: "c", type: "code", label: "Code" },
        { id: "h", type: "httpRequest", label: "HTTP" },
        { id: "s", type: "say", label: "Say" },
      ],
    };
    expect(scan([flow])).toEqual([]);
  });

  it("still flags a loaded but empty config", () => {
    const flow = {
      id: "f",
      name: "F",
      nodes: [{ id: "c", type: "code", label: "Code", config: { code: "" } }],
    };
    expect(scan([flow]).map((i) => i.type)).toContain("code_node_empty");
  });

  it("does not call an LLM unused while some node configs are missing", () => {
    const llm = {
      referenceId: "llm-ref",
      name: "GPT",
      connection_test: { is_credentials_valid: true },
    };
    const flow = { id: "f", name: "F", nodes: [{ id: "a", type: "aiAgentJob", label: "Agent" }] };
    expect(scan([flow], { llms: [llm] }).map((i) => i.type)).not.toContain("llm_unused");
  });

  it("honours skipChecks for inputs that failed to load", () => {
    const flow = {
      id: "f",
      name: "F",
      nodes: [{ id: "e", type: "myNode", extension: "my-ext", label: "Ext", config: {} }],
    };
    expect(scan([flow]).map((i) => i.type)).toContain("extension_node_type_not_registered");
    expect(scan([flow], { skipChecks: { extensions: true } })).toEqual([]);
  });
});

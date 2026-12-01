import {
  createProtocolConnection,
  StreamMessageReader,
  StreamMessageWriter,
  InitializeRequest,
  InitializedNotification,
  DidOpenTextDocumentNotification,
  DidChangeTextDocumentNotification,
  DidCloseTextDocumentNotification,
  DocumentDiagnosticRequest,
  ShutdownRequest,
  ExitNotification,
  PublishDiagnosticsNotification,
  DiagnosticSeverity,
  type InitializeParams,
  type Diagnostic,
  type DocumentDiagnosticReport,
} from "vscode-languageserver-protocol/node";
import type { ChildProcess } from "node:child_process";
import { fileUri } from "./util.js";

export interface OtherFileDiagnostics {
  uri: string;
  errorCount: number;
  warningCount: number;
  firstDiagnostic?: { severity: number; line: number; col: number; message: string; source?: string };
}

export interface DiagnosticResult {
  status: "ok" | "timeout" | "unavailable";
  diagnostics: Diagnostic[];
  otherFiles: OtherFileDiagnostics[];
  retryAttempts: number;
}

export interface LspClient {
  initialize(workspaceRoot: string): Promise<void>;
  supportsPullDiagnostics(): boolean;
  didOpen(uri: string, languageId: string, content: string): void;
  didChange(uri: string, content: string): void;
  didClose(uri: string): void;
  waitForDiagnostics(uri: string, timeoutMs: number): Promise<DiagnosticResult>;
  getAllDiagnostics(): Map<string, Diagnostic[]>;
  shutdown(): Promise<void>;
}

const SHUTDOWN_TIMEOUT_MS = 5_000;
const QUIESCENCE_MS = 200;
// An empty pull answer is only conclusive once the server is quiescent; confirm it
// with a second request because a server can answer empty while still loading.
const PULL_CONFIRM_MS = 250;
const PULL_REQUEST_TIMEOUT_MS = 10_000;
const READY_POLL_MS = 100;
// rust-analyzer runs `cargo check` under a long-lived progress token; it does not
// affect the correctness of on-demand diagnostics, so it must not gate readiness.
const ASYNC_CHECK_TOKEN_PREFIX = "rust-analyzer/flycheck";
// Cross-file reporting re-pulls the documents this session opened; the limit keeps
// that fan-out from dominating an edit's diagnostic budget.
const CROSS_FILE_DOCUMENT_LIMIT = 8;

function countDiagnostics(diags: Diagnostic[]): { errors: number; warnings: number } {
  let errors = 0;
  let warnings = 0;
  for (const d of diags) {
    if (d.severity === DiagnosticSeverity.Error) errors++;
    else if (d.severity === DiagnosticSeverity.Warning) warnings++;
  }
  return { errors, warnings };
}

function diagnosticMessage(d: Diagnostic): string {
  return typeof d.message === "string" ? d.message : d.message.value;
}

function diagnosticFingerprint(d: Diagnostic): string {
  return `${d.severity}:${d.range.start.line}:${d.range.start.character}:${diagnosticMessage(d)}`;
}

function fingerprintSet(diags: Diagnostic[]): Set<string> {
  const set = new Set<string>();
  for (const d of diags) {
    if (d.severity === DiagnosticSeverity.Error || d.severity === DiagnosticSeverity.Warning) {
      set.add(diagnosticFingerprint(d));
    }
  }
  return set;
}

function setsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const v of a) {
    if (!b.has(v)) return false;
  }
  return true;
}

export function createLspClient(child: ChildProcess): LspClient {
  if (!child.stdout || !child.stdin) {
    throw new Error("LSP child process must be spawned with stdio: pipe");
  }

  const connection = createProtocolConnection(
    new StreamMessageReader(child.stdout),
    new StreamMessageWriter(child.stdin),
  );

  interface DiagnosticEntry {
    diagnostics: Diagnostic[];
    generation: number;
    received: boolean;
    resolve?: () => void;
  }

  const diagnosticsMap = new Map<string, DiagnosticEntry>();
  const documentVersion = new Map<string, number>();
  const uriGeneration = new Map<string, number>();
  let crossFileCallback: ((changedUri: string) => void) | null = null;

  // Readiness: a server that reports serverStatus (rust-analyzer) or uses progress
  // tokens tells us when its analysis is settled. Until then any diagnostic answer
  // (especially an empty one) is provisional.
  let pullSupported = false;
  let quiescent: boolean | undefined;
  const activeProgress = new Set<string>();
  const stateListeners = new Set<() => void>();

  const notifyStateChange = () => {
    for (const listener of [...stateListeners]) listener();
  };

  const isAsyncCheckToken = (token: string) => token.startsWith(ASYNC_CHECK_TOKEN_PREFIX);

  const isReady = (): boolean => {
    if (quiescent === false) return false;
    for (const token of activeProgress) {
      if (!isAsyncCheckToken(token)) return false;
    }
    return true;
  };

  const waitForStateChange = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        stateListeners.delete(finish);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      stateListeners.add(finish);
    });

  connection.onRequest("window/workDoneProgress/create", () => null);
  connection.onRequest("client/registerCapability", () => null);
  connection.onRequest("workspace/configuration", (params: { items?: unknown[] }) =>
    (params?.items ?? []).map(() => null),
  );

  connection.onNotification("experimental/serverStatus", (params: { quiescent?: boolean }) => {
    quiescent = params?.quiescent;
    notifyStateChange();
  });

  connection.onNotification("$/progress", (params: { token: string | number; value?: { kind?: string } }) => {
    const token = String(params.token);
    if (params.value?.kind === "begin") activeProgress.add(token);
    else if (params.value?.kind === "end") activeProgress.delete(token);
    notifyStateChange();
  });

  connection.onNotification(PublishDiagnosticsNotification.type, (params) => {
    const entry = diagnosticsMap.get(params.uri);
    if (entry) {
      const currentGen = uriGeneration.get(params.uri) ?? 0;
      if (entry.generation !== currentGen) return;
      entry.diagnostics = params.diagnostics;
      entry.received = true;
      entry.resolve?.();
    } else {
      const gen = uriGeneration.get(params.uri) ?? 0;
      diagnosticsMap.set(params.uri, { diagnostics: params.diagnostics, generation: gen, received: true });
    }
    if (crossFileCallback) crossFileCallback(params.uri);
  });

  connection.listen();

  async function pullOnce(
    uri: string,
    timeoutMs: number = PULL_REQUEST_TIMEOUT_MS,
  ): Promise<{ diagnostics: Diagnostic[] } | { error: string }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const report = (await Promise.race([
        connection.sendRequest(DocumentDiagnosticRequest.type, { textDocument: { uri } }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("diagnostic request timed out")), timeoutMs);
        }),
      ])) as DocumentDiagnosticReport;
      const items = (report as { items?: Diagnostic[] })?.items;
      return { diagnostics: Array.isArray(items) ? items : [] };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  // Push-only servers report cross-file impact through publishDiagnostics. A
  // pull-only server (rust-analyzer) does not, so refresh the documents this
  // session already opened to keep other-file reporting working. Bounded by the
  // caller's deadline and to the most recent CROSS_FILE_DOCUMENT_LIMIT documents,
  // so an edit can never exceed its diagnostic budget.
  async function refreshOtherDocuments(targetUri: string, deadline: number) {
    const others = [...documentVersion.keys()]
      .filter((uri) => uri !== targetUri)
      .slice(-CROSS_FILE_DOCUMENT_LIMIT);
    for (const uri of others) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      const answer = await pullOnce(uri, Math.min(PULL_REQUEST_TIMEOUT_MS, remaining));
      if ("error" in answer) continue;
      const entry = diagnosticsMap.get(uri);
      if (entry && entry.generation !== (uriGeneration.get(uri) ?? 0)) continue;
      if (entry) entry.diagnostics = answer.diagnostics;
      else diagnosticsMap.set(uri, { diagnostics: answer.diagnostics, generation: uriGeneration.get(uri) ?? 0, received: true });
    }
  }

  async function pullUntilSettled(
    uri: string,
    deadline: number,
  ): Promise<{ settled: boolean; diagnostics: Diagnostic[] }> {
    while (Date.now() < deadline) {
      if (!isReady()) {
        await waitForStateChange(Math.min(READY_POLL_MS, Math.max(1, deadline - Date.now())));
        continue;
      }

      const first = await pullOnce(uri);
      if ("error" in first) {
        await sleep(READY_POLL_MS);
        continue;
      }
      if (first.diagnostics.length > 0) return { settled: true, diagnostics: first.diagnostics };

      // Empty answer: only conclusive if it survives quiescence.
      await sleep(PULL_CONFIRM_MS);
      if (!isReady()) continue;

      const second = await pullOnce(uri);
      if ("error" in second) continue;
      return { settled: true, diagnostics: second.diagnostics };
    }
    return { settled: false, diagnostics: [] };
  }

  return {
    async initialize(workspaceRoot: string) {
      const params: InitializeParams = {
        processId: child.pid ?? null,
        rootUri: fileUri(workspaceRoot),
        capabilities: {
          textDocument: {
            synchronization: {
              dynamicRegistration: false,
              willSave: false,
              willSaveWaitUntil: false,
              didSave: false,
            },
            publishDiagnostics: {
              relatedInformation: false,
            },
            diagnostic: {
              dynamicRegistration: false,
              relatedDocumentSupport: false,
            },
          },
          workspace: {
            workspaceFolders: true,
            configuration: true,
          },
          window: {
            workDoneProgress: true,
          },
          experimental: {
            serverStatusNotification: true,
          },
        },
        workspaceFolders: [{ uri: fileUri(workspaceRoot), name: "workspace" }],
      };

      const result = await connection.sendRequest(InitializeRequest.type, params);
      pullSupported = Boolean(result.capabilities?.diagnosticProvider);
      connection.sendNotification(InitializedNotification.type, {});
    },

    supportsPullDiagnostics() {
      return pullSupported;
    },

    didOpen(uri: string, languageId: string, content: string) {
      const gen = (uriGeneration.get(uri) ?? 0) + 1;
      uriGeneration.set(uri, gen);
      documentVersion.set(uri, 1);
      diagnosticsMap.set(uri, { diagnostics: [], generation: gen, received: false });
      connection.sendNotification(DidOpenTextDocumentNotification.type, {
        textDocument: { uri, languageId, version: 1, text: content },
      });
    },

    didChange(uri: string, content: string) {
      const version = (documentVersion.get(uri) ?? 1) + 1;
      const gen = (uriGeneration.get(uri) ?? 0) + 1;
      uriGeneration.set(uri, gen);
      documentVersion.set(uri, version);
      diagnosticsMap.set(uri, { diagnostics: [], generation: gen, received: false });
      connection.sendNotification(DidChangeTextDocumentNotification.type, {
        textDocument: { uri, version },
        contentChanges: [{ text: content }],
      });
    },

    didClose(uri: string) {
      const gen = (uriGeneration.get(uri) ?? 0) + 1;
      uriGeneration.set(uri, gen);
      connection.sendNotification(DidCloseTextDocumentNotification.type, {
        textDocument: { uri },
      });
      diagnosticsMap.delete(uri);
      documentVersion.delete(uri);
    },

    async waitForDiagnostics(uri: string, timeoutMs: number): Promise<DiagnosticResult> {
      const targetGen = uriGeneration.get(uri) ?? 0;

      const preSnapshot = new Map<string, Set<string>>();
      for (const [trackedUri, entry] of diagnosticsMap) {
        if (trackedUri !== uri) {
          preSnapshot.set(trackedUri, fingerprintSet(entry.diagnostics));
        }
      }

      const collectOtherFiles = (): OtherFileDiagnostics[] => {
        const result: OtherFileDiagnostics[] = [];
        for (const [trackedUri, entry] of diagnosticsMap) {
          if (trackedUri === uri) continue;
          const postFp = fingerprintSet(entry.diagnostics);
          const preFp = preSnapshot.get(trackedUri) ?? new Set();
          if (setsEqual(postFp, preFp)) continue;
          const post = countDiagnostics(entry.diagnostics);
          const first =
            entry.diagnostics.find((d) => d.severity === DiagnosticSeverity.Error) ??
            entry.diagnostics.find((d) => d.severity === DiagnosticSeverity.Warning);
          result.push({
            uri: trackedUri,
            errorCount: post.errors,
            warningCount: post.warnings,
            ...(first && {
              firstDiagnostic: {
                severity: first.severity ?? DiagnosticSeverity.Error,
                line: first.range.start.line,
                col: first.range.start.character,
                message: diagnosticMessage(first),
                ...(first.source && { source: first.source }),
              },
            }),
          });
        }
        return result;
      };

      if (pullSupported) {
        const deadline = Date.now() + timeoutMs;
        const { settled, diagnostics } = await pullUntilSettled(uri, deadline);
        if (settled) await refreshOtherDocuments(uri, deadline);
        const entry = diagnosticsMap.get(uri);
        if (entry) {
          entry.diagnostics = diagnostics;
          entry.received = true;
        } else {
          diagnosticsMap.set(uri, { diagnostics, generation: targetGen, received: true });
        }
        return {
          status: settled ? "ok" : "timeout",
          diagnostics,
          otherFiles: collectOtherFiles(),
          retryAttempts: 0,
        };
      }

      return new Promise<DiagnosticResult>((resolve) => {
        let settled = false;
        let quiescenceTimer: ReturnType<typeof setTimeout> | null = null;

        const settle = (status: "ok" | "timeout") => {
          if (settled) return;
          settled = true;
          crossFileCallback = null;
          if (quiescenceTimer) clearTimeout(quiescenceTimer);
          resolve({
            status,
            diagnostics: diagnosticsMap.get(uri)?.diagnostics ?? [],
            otherFiles: collectOtherFiles(),
            retryAttempts: 0,
          });
        };

        const resetQuiescence = () => {
          if (settled) return;
          if (quiescenceTimer) clearTimeout(quiescenceTimer);
          quiescenceTimer = setTimeout(() => settle("ok"), QUIESCENCE_MS);
        };

        const timeout = setTimeout(() => {
          settle("timeout");
        }, timeoutMs);

        const entry = diagnosticsMap.get(uri) ?? { diagnostics: [], generation: targetGen, received: false };

        entry.resolve = () => {
          clearTimeout(timeout);
          resetQuiescence();
        };
        diagnosticsMap.set(uri, entry);

        // when a non-target URI publishes diagnostics that differ from the
        // pre-snapshot, start quiescence — this catches the case where the
        // edited file is valid but dependents break
        crossFileCallback = (changedUri: string) => {
          if (settled || changedUri === uri) return;
          const preFp = preSnapshot.get(changedUri) ?? new Set<string>();
          const postFp = fingerprintSet(diagnosticsMap.get(changedUri)?.diagnostics ?? []);
          if (!setsEqual(preFp, postFp)) {
            clearTimeout(timeout);
            resetQuiescence();
          }
        };

        if (entry.received) {
          clearTimeout(timeout);
          resetQuiescence();
        }
      });
    },

    getAllDiagnostics(): Map<string, Diagnostic[]> {
      const result = new Map<string, Diagnostic[]>();
      for (const [uri, entry] of diagnosticsMap) {
        if (entry.diagnostics.length > 0) {
          result.set(uri, [...entry.diagnostics]);
        }
      }
      return result;
    },

    async shutdown() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          connection.sendRequest(ShutdownRequest.type),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("shutdown timed out")), SHUTDOWN_TIMEOUT_MS);
          }),
        ]);
        await connection.sendNotification(ExitNotification.type);
      } catch {
        // timed out or server already exited
      } finally {
        if (timer) clearTimeout(timer);
      }
      connection.dispose();
    },
  };
}

// SWAT TAF Test Runner
// Registers a Test Explorer run profile ("taf") on top of the unmodified
// vscjava.vscode-java-test extension, and launches SWAT TAF tests via
// `java -Dtaf.suite=<FQCN> ... com.ericsson.taf.Main` — the same entry point
// as scripts/taf-run.sh in the swat repo.

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';

// ---------------------------------------------------------------------------
// Mirrored types from vscjava.vscode-java-test's proposed API
// (java-test-runner.api.ts). Kept local on purpose: no compile-time coupling.
// ---------------------------------------------------------------------------

const enum TestKind { JUnit5 = 0, JUnit = 1, TestNG = 2, JUnit6 = 3, None = 100 }
const enum TestLevel { Root = 0, Workspace = 1, WorkspaceFolder = 2, Project = 3, Package = 4, Class = 5, Method = 6, Invocation = 7 }

/** Mirrors TestResultState in java-test-runner.api.ts */
const enum TestResultState { Queued = 1, Running = 2, Passed = 3, Failed = 4, Skipped = 5, Errored = 6 }

interface TestItemStatusChangeEvent {
    /** Format: `<project>@<package>.<Class>[$<Nested>][#<method>...]` */
    testId: string;
    state: TestResultState;
    displayName?: string;
    message?: string;
    duration?: number;
}

interface TestFinishEvent { statusCode: number; message?: string; }

interface IRunTestContext {
    isDebug: boolean;
    kind: TestKind;
    projectName: string;
    testItems: vscode.TestItem[];
    testRun: vscode.TestRun;
    workspaceFolder: vscode.WorkspaceFolder;
    profile?: vscode.TestRunProfile;
    testConfig?: unknown;
}

interface TestRunner {
    launch(context: IRunTestContext): vscode.ProviderResult<void>;
    onDidChangeTestItemStatus: vscode.Event<TestItemStatusChangeEvent>;
    onDidFinishTestRun: vscode.Event<TestFinishEvent>;
}

interface JavaTestExtensionApi {
    registerTestProfile(name: string, kind: vscode.TestRunProfileKind, runner: TestRunner): void;
}

/** Response of the JDT-LS delegate command `vscode.java.test.junit.argument`. */
interface JUnitLaunchArguments {
    workingDirectory: string;
    mainClass: string;
    projectName: string;
    classpath: string[];
    modulepath: string[];
    vmArguments: string[];
    programArguments: string[];
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const TAF_MAIN_CLASS = 'com.ericsson.taf.Main';
const PROFILE_NAME = 'taf';
/** JDT-LS delegate command registered by the java-test plugin; resolves a project's test classpath. */
const CMD_RESOLVE_LAUNCH_ARGS = 'vscode.java.test.junit.argument';
const CMD_EXECUTE_WORKSPACE_COMMAND = 'java.execute.workspaceCommand';
/** Marker property so we can find our own debug sessions in DAP trackers. */
const TAF_RUN_ID = '__swatTafRunId';
/** Safety guard: running more classes than this asks for confirmation first. */
const MAX_CLASSES_WITHOUT_CONFIRM = 20;
/** Name of the `java.test.config` entry managed by the maas guard (see syncStockRunGuard). */
const GUARD_CONFIG_NAME = 'swat-taf-runner-no-maas';
/** Main class of the stock *Test Runner for Java* TestNG runner. */
const STOCK_TESTNG_MAIN_CLASS = 'com.microsoft.java.test.runner.Launcher';
/** workspaceState key so the stock-profile warning is shown only once per workspace. */
const STOCK_WARN_KEY = 'swatTafRunner.stockProfileWarningShown';

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    const javaTest = vscode.extensions.getExtension<JavaTestExtensionApi>('vscjava.vscode-java-test');
    if (!javaTest) {
        vscode.window.showErrorMessage('SWAT TAF Runner: extension "vscjava.vscode-java-test" (Debugger for Java / Test Runner for Java) is not installed.');
        return;
    }
    const api = await javaTest.activate();
    if (!api || typeof api.registerTestProfile !== 'function') {
        vscode.window.showErrorMessage('SWAT TAF Runner: this version of vscode-java-test does not expose registerTestProfile(). Pin a compatible version or update swat-taf-runner.');
        return;
    }

    const runner = new TafRunner(context);
    api.registerTestProfile(PROFILE_NAME, vscode.TestRunProfileKind.Run, runner);
    api.registerTestProfile(PROFILE_NAME, vscode.TestRunProfileKind.Debug, runner);
    console.log('SWAT TAF Runner: registered "taf" run/debug profiles.');

    // Keep the maas guard in sync (see syncStockRunGuard): stock-profile runs must not be able
    // to spam `400 suiteFile required` when the user disabled live reporting.
    const syncAll = async (userInitiated: boolean): Promise<void> => {
        for (const folder of vscode.workspace.workspaceFolders ?? []) {
            try {
                await syncStockRunGuard(context, folder, userInitiated);
            } catch (error) {
                console.warn('SWAT TAF Runner: maas guard sync failed', error);
            }
        }
    };
    await syncAll(false);
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
        if (!event.affectsConfiguration('swat-taf-runner') && !event.affectsConfiguration('java.test')) {
            return;
        }
        void syncAll(false);
    }));
    context.subscriptions.push(vscode.commands.registerCommand('swat-taf-runner.syncMaasGuard', () => syncAll(true)));
    context.subscriptions.push(vscode.debug.onDidStartDebugSession((session) => warnIfStockTafRun(context, session)));
}

export function deactivate(): void { /* nothing to clean up */ }

// ---------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------

class TafRunner implements TestRunner {
    private readonly statusEmitter = new vscode.EventEmitter<TestItemStatusChangeEvent>();
    private readonly finishEmitter = new vscode.EventEmitter<TestFinishEvent>();
    readonly onDidChangeTestItemStatus = this.statusEmitter.event;
    readonly onDidFinishTestRun = this.finishEmitter.event;

    constructor(private readonly extensionContext: vscode.ExtensionContext) {}

    async launch(context: IRunTestContext): Promise<void> {
        try {
            // Do NOT gate on context.kind here. vscode-java-test hands TestKind.None (100) to every
            // extension-registered runner: the real kind is only resolved on its built-in runner path
            // (runTests() in its testController.ts assigns `testContext.kind = kind` *after* the
            // `if (testRunner) { executeWithTestRunner(...); continue; }` branch). Gating on
            // TestKind.TestNG therefore made the `taf` profile bail out with a warning on every run.
            // Selecting the `taf` profile is the opt-in; TAF is TestNG-based, and non-TAF selections
            // fail later at launch-argument resolution.

            // Map requested items to TAF-runnable class ids: `project@pkg.Class[$Nested]`
            // (method-level ids `...#method` collapse to their class; TAF runs whole classes/suites).
            const classIds: string[] = [];
            const methodIdsByClass = new Map<string, string[]>();
            for (const item of context.testItems) {
                const hash = item.id.indexOf('#');
                const classId = hash >= 0 ? item.id.substring(0, hash) : item.id;
                if (!classIds.includes(classId)) {
                    classIds.push(classId);
                }
                if (hash >= 0) {
                    const list = methodIdsByClass.get(classId) ?? [];
                    list.push(item.id);
                    methodIdsByClass.set(classId, list);
                }
            }

            if (classIds.length > MAX_CLASSES_WITHOUT_CONFIRM) {
                const answer = await vscode.window.showWarningMessage(
                    `This starts ${classIds.length} TAF JVM launches (one per test class), sequentially. Continue?`,
                    { modal: true }, 'Run');
                if (answer !== 'Run') {
                    this.finishEmitter.fire({ statusCode: 0 });
                    return;
                }
            }

            // Optional pre-run Maven build: JDT-LS autobuild is disabled in the swat workspace, so
            // edited test code is only picked up after `scripts/taf-run.sh -c` (mvn compile -pl taf_tests).
            const buildMode = vscode.workspace.getConfiguration('swat-taf-runner', context.workspaceFolder.uri)
                .get<string>('buildBeforeRun') ?? 'auto';
            if (buildMode !== 'never') {
                const stale = buildMode === 'always' || await isTestBuildStale(context.workspaceFolder);
                if (stale) {
                    const build = await runIncrementalBuild(context.workspaceFolder, context.testRun);
                    if (!build.ok) {
                        const message = `TAF build failed (scripts/taf-run.sh -c):\n${tail(build.output, 40)}`;
                        for (const classId of classIds) {
                            this.statusEmitter.fire({ testId: classId, state: TestResultState.Errored, message });
                        }
                        this.finishEmitter.fire({ statusCode: 2, message: `SWAT TAF Runner: ${message}` });
                        return;
                    }
                }
            }

            for (const classId of classIds) {
                await this.runOneClass(classId, methodIdsByClass.get(classId) ?? [], context);
            }
            this.finishEmitter.fire({ statusCode: 0 });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            vscode.window.showErrorMessage(`SWAT TAF Runner: ${message}`);
            this.finishEmitter.fire({ statusCode: 2, message });
        }
    }

    /**
     * Runs one TAF test class (or nested suite) in its own JVM and reports the verdict.
     * @param classId test item id of the class, format `project@pkg.Class[$Nested]`
     */
    private async runOneClass(classId: string, methodIds: string[], context: IRunTestContext): Promise<void> {
        const fqcn = classId.substring(classId.indexOf('@') + 1); // already uses '$' for nested suites — TAF-ready
        const startedAt = Date.now();
        this.statusEmitter.fire({ testId: classId, state: TestResultState.Running });

        // 1. Resolve the project's test classpath via the java-test JDT-LS plugin.
        const response = await vscode.commands.executeCommand<{ body?: JUnitLaunchArguments; errorMessage?: string }>(
            CMD_EXECUTE_WORKSPACE_COMMAND,
            CMD_RESOLVE_LAUNCH_ARGS,
            JSON.stringify({
                projectName: context.projectName,
                testLevel: TestLevel.Class,
                testKind: TestKind.TestNG,
                testNames: [fqcn],
                testHandles: [],
                uniqueId: undefined,
            }));
        if (!response?.body || response.errorMessage) {
            throw new Error(response?.errorMessage || 'Failed to resolve launch arguments (is the Java project import finished?)');
        }
        const launchArgs = response.body;

        // 2. Build the TAF launch configuration (mirrors scripts/taf-run.sh).
        const cfg = vscode.workspace.getConfiguration('swat-taf-runner', context.workspaceFolder.uri);
        const javaHome = cfg.get<string>('javaHome') ?? '';
        const dispatcherProperties = cfg.get<string>('dispatcherProperties') ?? '';
        const testbenchName = cfg.get<string>('testbenchName') ?? '';
        const extraVmArgs = cfg.get<string[]>('extraVmArgs') ?? [];

        const vmArgs: string[] = [...(launchArgs.vmArguments ?? []), `-Dtaf.suite=${fqcn}`];
        if (dispatcherProperties) {
            vmArgs.push(`-Ddispatcher.properties=${dispatcherProperties}`);
        }
        const liveReport = cfg.get<boolean>('liveReport') ?? true;
        if (!liveReport) {
            // Dispatcher-side flag (skips StaticSuiteProtocol live-report processing).
            vmArgs.push('-DliveReportEnabled=false');
        }
        // Execution template selection. System properties override the properties file
        // (TafProperties: "System property already defined, ignoring value from properties file").
        // liveReport=false needs MaasReporter GONE from the taf.template — the reporter is
        // declared unconditionally in templates/default.yaml and only uploads to maas.
        let tafTemplate = cfg.get<string>('tafTemplate') ?? '';
        if (!tafTemplate && !liveReport) {
            tafTemplate = await deriveNoMaasTemplate(this.extensionContext, context.workspaceFolder);
            if (!tafTemplate) {
                vscode.window.showWarningMessage(
                    'SWAT TAF Runner: could not generate the no-maas template — running with the stock template (maas 400 spam possible).');
            }
        }
        if (tafTemplate) {
            vmArgs.push(`-Dtaf.template=${tafTemplate}`);
        }
        if (testbenchName) {
            // NOTE: the single quotes around the bench name MUST be backslash-escaped.
            // vscode-java-debug serializes the vmArgs array (concatArgs) and the Java debug server
            // then re-parses that string with a quote-aware parser (DebugUtility.parseArguments),
            // which strips plain single quotes — TAF would receive
            // `bench.nameMatches(ci-329-...)` and JEXL fails with "variable 'ci' is undefined".
            vmArgs.push(`-Dtestbench.name=${testbenchName}`,
                `-Dtestbench.expression=bench.nameMatches(\\'${testbenchName}\\')`);
        }
        vmArgs.push(...extraVmArgs);

        const runId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const debugConfig: vscode.DebugConfiguration = {
            type: 'java',
            request: 'launch',
            name: `TAF: ${fqcn.substring(fqcn.lastIndexOf('.') + 1)}`,
            projectName: launchArgs.projectName || context.projectName,
            mainClass: TAF_MAIN_CLASS,
            classPaths: launchArgs.classpath ?? [],
            modulePaths: launchArgs.modulepath ?? [],
            vmArgs,
            cwd: context.workspaceFolder.uri.fsPath,
            console: 'internalConsole',
            noDebug: !context.isDebug,
            javaExec: javaHome ? `${javaHome}/bin/java` : undefined,
            [TAF_RUN_ID]: runId,
        };

        context.testRun.appendOutput(`\r\n=== TAF launch: java ${vmArgs.join(' ')} ${TAF_MAIN_CLASS} ===\r\n`);
        const { output, exitCode } = await runDebugSession(context.workspaceFolder, debugConfig, runId, context.testRun);

        // 3. Verdict: parse TAF/TestNG console output (same markers taf-run.sh greps for).
        const verdict = parseVerdict(output, exitCode);
        const duration = Date.now() - startedAt;
        this.statusEmitter.fire({ testId: classId, state: verdict.state, message: verdict.message, duration });
        for (const methodId of methodIds) {
            this.statusEmitter.fire({ testId: methodId, state: verdict.state, message: verdict.message, duration });
        }
    }
}

// ---------------------------------------------------------------------------
// Debug session plumbing
// ---------------------------------------------------------------------------

interface SessionResult { output: string; exitCode: number | undefined; }

/**
 * Starts a java debug session and resolves with its captured console output
 * and exit code when the session terminates. Output is mirrored live into the
 * Test Results view via testRun.appendOutput.
 */
async function runDebugSession(
    workspaceFolder: vscode.WorkspaceFolder,
    debugConfig: vscode.DebugConfiguration,
    runId: string,
    testRun: vscode.TestRun,
): Promise<SessionResult> {
    let output = '';
    let exitCode: number | undefined;
    const disposables: vscode.Disposable[] = [];

    const done = new Promise<SessionResult>((resolve) => {
        disposables.push(vscode.debug.registerDebugAdapterTrackerFactory('java', {
            createDebugAdapterTracker(session: vscode.DebugSession): vscode.DebugAdapterTracker | undefined {
                if (session.configuration[TAF_RUN_ID] !== runId) {
                    return undefined;
                }
                return {
                    onDidSendMessage(message: { type?: string; event?: string; body?: { output?: string; exitCode?: number } }): void {
                        if (message?.type !== 'event') {
                            return;
                        }
                        if (message.event === 'output' && typeof message.body?.output === 'string') {
                            output += message.body.output;
                            testRun.appendOutput(message.body.output.replace(/\r?\n/g, '\r\n'));
                        } else if (message.event === 'exited') {
                            exitCode = message.body?.exitCode;
                        }
                    },
                };
            },
        }));
        disposables.push(vscode.debug.onDidTerminateDebugSession((session: vscode.DebugSession) => {
            if (session.configuration[TAF_RUN_ID] === runId) {
                resolve({ output, exitCode });
            }
        }));
    });

    const started = await vscode.debug.startDebugging(workspaceFolder, debugConfig);
    if (!started) {
        for (const d of disposables) { d.dispose(); }
        throw new Error('Failed to start the debug session (check the java debugger installation).');
    }
    try {
        return await done;
    } finally {
        for (const d of disposables) { d.dispose(); }
    }
}

// ---------------------------------------------------------------------------
// Verdict parsing
// ---------------------------------------------------------------------------

function parseVerdict(output: string, exitCode: number | undefined): { state: TestResultState; message?: string } {
    const failedLines = output.match(/^.*\bFAILED\b.*$/gm);
    if (failedLines && failedLines.length > 0) {
        return { state: TestResultState.Failed, message: tail(output, 100) };
    }
    if (/\bPASSED\b/.test(output) || exitCode === 0) {
        return { state: TestResultState.Passed };
    }
    if (/\bSKIPPED\b/.test(output)) {
        return { state: TestResultState.Skipped };
    }
    return { state: TestResultState.Errored, message: tail(output, 100) };
}

function tail(text: string, maxLines: number): string {
    const lines = text.split(/\r?\n/);
    return lines.slice(Math.max(0, lines.length - maxLines)).join('\n');
}

/**
 * Removes the `type: "com.ericsson.taf.core.report.MaasReporter"` entry from a taf template's
 * reporter list. Entry braces are at exactly 4-space indent (nested config braces are deeper).
 * Returns null if the block can't be located safely.
 */
function stripMaasReporterBlock(yaml: string): string | null {
    const lines = yaml.split('\n');
    const typeIdx = lines.findIndex(l => l.includes('type: "com.ericsson.taf.core.report.MaasReporter"'));
    if (typeIdx < 0) {
        return null;
    }
    let start = -1;
    for (let i = typeIdx; i >= 0; i--) {
        if (/^    \{$/.test(lines[i])) { start = i; break; }
    }
    let end = -1;
    for (let i = typeIdx; i < lines.length; i++) {
        if (/^    \}$/.test(lines[i])) { end = i; break; }
    }
    if (start < 0 || end < 0) {
        return null;
    }
    if (!lines.slice(start, end + 1).join('\n').includes('MaasReporter')) {
        return null;
    }
    lines.splice(start, end - start + 1);
    // If the removed entry was the list's last one, drop the now-dangling comma on the previous entry.
    const nextNonEmpty = lines.slice(start).find(l => l.trim().length > 0) ?? '';
    if (nextNonEmpty.trim().startsWith(']') && start > 0 && lines[start - 1].trimEnd().endsWith('},')) {
        lines[start - 1] = lines[start - 1].trimEnd().slice(0, -1);
    }
    return lines.join('\n');
}

// ---------------------------------------------------------------------------
// No-maas template derivation
// ---------------------------------------------------------------------------

/**
 * Builds a maas-free TAF execution template by removing the MaasReporter block from the repo's
 * own templates/default.yaml (so it auto-tracks framework changes), writes it to the extension's
 * global storage, and returns its absolute path. Returns '' on failure (callers then fall back to
 * the stock template).
 */
async function deriveNoMaasTemplate(extensionContext: vscode.ExtensionContext, workspaceFolder: vscode.WorkspaceFolder): Promise<string> {
    try {
        const source = path.join(workspaceFolder.uri.fsPath,
            'framework', 'taf_core', 'src', 'main', 'resources', 'templates', 'default.yaml');
        const yaml = await fs.promises.readFile(source, 'utf8');
        const stripped = stripMaasReporterBlock(yaml);
        if (stripped === null) {
            console.warn('SWAT TAF Runner: could not strip MaasReporter from framework/taf_core templates/default.yaml.');
            return '';
        }
        const dir = extensionContext.globalStorageUri.fsPath;
        await fs.promises.mkdir(dir, { recursive: true });
        const target = path.join(dir, 'default-no-maas.yaml');
        try {
            const existing = await fs.promises.readFile(target, 'utf8');
            if (existing === stripped) {
                return target; // already up to date — keep disk churn low
            }
        } catch { /* target does not exist yet */ }
        await fs.promises.writeFile(target, stripped, 'utf8');
        return target;
    } catch (error) {
        console.warn('SWAT TAF Runner: failed to derive no-maas template', error);
        return '';
    }
}

// ---------------------------------------------------------------------------
// Pre-run build (JDT-LS autobuild is disabled in the swat workspace)
// ---------------------------------------------------------------------------

/**
 * Newest mtime (ms) of any file below `root`; 0 when the directory does not exist.
 * Build/VCS directories are skipped on purpose.
 */
async function newestMtime(root: string): Promise<number> {
    let newest = 0;
    const stack: string[] = [root];
    while (stack.length > 0) {
        const dir = stack.pop() as string;
        let entries: fs.Dirent[];
        try {
            entries = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (entry.name === 'target' || entry.name === '.git' || entry.name === 'node_modules') {
                    continue;
                }
                stack.push(full);
            } else if (entry.isFile()) {
                try {
                    const stat = await fs.promises.stat(full);
                    if (stat.mtimeMs > newest) {
                        newest = stat.mtimeMs;
                    }
                } catch { /* ignore unreadable files */ }
            }
        }
    }
    return newest;
}

/** True when taf_tests sources/resources are newer than the output under taf_tests/target. */
async function isTestBuildStale(folder: vscode.WorkspaceFolder): Promise<boolean> {
    const base = folder.uri.fsPath;
    const [srcNewest, classesNewest, testClassesNewest] = await Promise.all([
        newestMtime(path.join(base, 'taf_tests', 'src')),
        newestMtime(path.join(base, 'taf_tests', 'target', 'classes')),
        newestMtime(path.join(base, 'taf_tests', 'target', 'test-classes')),
    ]);
    if (srcNewest === 0) {
        return false; // not a swat checkout — nothing to build
    }
    if (classesNewest === 0 && testClassesNewest === 0) {
        return true; // never built
    }
    return srcNewest > Math.max(classesNewest, testClassesNewest);
}

/**
 * Runs `scripts/taf-run.sh -r <folder> -c` (fast incremental build: `mvn compile -pl taf_tests`)
 * and mirrors the output into the Test Results view. Resolves with `ok=false` when the build
 * fails or the script cannot be started.
 *
 * `swat-taf-runner.buildMavenArgs` is exported via the MAVEN_ARGS environment variable (Maven 3.9+).
 * The defaults (`-o -Dmaven.compiler.useIncrementalCompilation=false`) cut a 1-file rebuild from
 * ~52s (compiler plugin recompiles all ~6.6k sources) to ~3.5s (only stale sources).
 */
async function runIncrementalBuild(folder: vscode.WorkspaceFolder, testRun: vscode.TestRun): Promise<{ ok: boolean; output: string }> {
    const script = path.join(folder.uri.fsPath, 'scripts', 'taf-run.sh');
    if (!fs.existsSync(script)) {
        console.warn('SWAT TAF Runner: scripts/taf-run.sh not found — skipping the pre-run build.');
        return { ok: true, output: '' };
    }
    const mavenArgs = vscode.workspace.getConfiguration('swat-taf-runner', folder.uri).get<string[]>('buildMavenArgs') ?? [];
    testRun.appendOutput(`\r\n=== SWAT TAF Runner: sources changed → building (scripts/taf-run.sh -c, MAVEN_ARGS='${mavenArgs.join(' ')}') ===\r\n`);
    return await new Promise<{ ok: boolean; output: string }>((resolve) => {
        let output = '';
        const child = spawn('bash', [script, '-r', folder.uri.fsPath, '-c'], {
            cwd: folder.uri.fsPath,
            env: { ...process.env, ...(mavenArgs.length > 0 ? { MAVEN_ARGS: mavenArgs.join(' ') } : {}) },
        });
        const onData = (data: Buffer): void => {
            const text = data.toString();
            output += text;
            testRun.appendOutput(text.replace(/\r?\n/g, '\r\n'));
        };
        child.stdout?.on('data', onData);
        child.stderr?.on('data', onData);
        const cancellation = testRun.token.onCancellationRequested(() => {
            try { child.kill(); } catch { /* ignore */ }
        });
        child.on('error', (error) => {
            cancellation.dispose();
            output += `\n${String(error)}`;
            resolve({ ok: false, output });
        });
        child.on('close', (code) => {
            cancellation.dispose();
            resolve({ ok: code === 0, output });
        });
    });
}

// ---------------------------------------------------------------------------
// Maas guard for stock-profile runs (java.test.config)
// ---------------------------------------------------------------------------

const guardsInFlight = new Set<string>();
/** One-shot flag so a conflicting java.test.defaultConfig is reported to the user only once per session. */
let guardConflictWarned = false;

/**
 * Keeps `java.test.config` / `java.test.defaultConfig` in sync so that EVERY Test Explorer run —
 * including the built-in stock profiles, which ignore the `swat-taf-runner.*` settings — starts
 * with `-Dtaf.template=<no-maas template>` and `-DliveReportEnabled=false`.
 *
 * Why: the stock Test Runner for Java starts TestNG through
 * `com.microsoft.java.test.runner.Launcher`. TAF then half-bootstraps via its own TestNG listener,
 * and MaasReporter spams `400 {"suiteFile":["This field is required."]}` for such ad-hoc runs while
 * `HttpPostJsonAsync.join()` can keep the JVM alive for up to 30 minutes at shutdown. The `vmArgs`
 * of the `java.test.config` entry are appended to every stock launch (see launchUtils.ts of
 * vscode-java-test), and `-Dtaf.template` overrides the template from templates/default.properties
 * (TafProperties: "System property already defined, ignoring value from properties file").
 *
 * Active only while `swat-taf-runner.liveReport` is false and `swat-taf-runner.guardStockRuns` is
 * true. Existing user configurations are never replaced; on conflicts the guard is skipped.
 */
async function syncStockRunGuard(extensionContext: vscode.ExtensionContext, folder: vscode.WorkspaceFolder, userInitiated: boolean): Promise<void> {
    const key = folder.uri.toString();
    if (guardsInFlight.has(key)) {
        return;
    }
    guardsInFlight.add(key);
    try {
        await syncStockRunGuardInternal(extensionContext, folder, userInitiated);
    } finally {
        guardsInFlight.delete(key);
    }
}

async function syncStockRunGuardInternal(extensionContext: vscode.ExtensionContext, folder: vscode.WorkspaceFolder, userInitiated: boolean): Promise<void> {
    const runnerCfg = vscode.workspace.getConfiguration('swat-taf-runner', folder.uri);
    const liveReport = runnerCfg.get<boolean>('liveReport') ?? true;
    const guardEnabled = runnerCfg.get<boolean>('guardStockRuns') ?? true;
    const testbenchName = runnerCfg.get<string>('testbenchName') ?? '';

    const javaCfg = vscode.workspace.getConfiguration('java', folder.uri);
    const existing = javaCfg.get<unknown>('test.config');
    const defaultName = javaCfg.get<string>('test.defaultConfig');

    // Normalize java.test.config (object or array) to a list of meaningful entries. Empty objects
    // (e.g. a leftover `"java.test.config": {}` in Machine/User settings) must not count as a
    // configuration — they would otherwise make the guard skip (and the maas spam stay).
    const rawEntries: Array<Record<string, unknown>> = [];
    if (Array.isArray(existing)) {
        rawEntries.push(...existing.filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object'));
    } else if (existing && typeof existing === 'object') {
        rawEntries.push(existing as Record<string, unknown>);
    }
    const entries = rawEntries.filter((entry) => Object.keys(entry).length > 0);
    const ourIndex = entries.findIndex((entry) => entry.name === GUARD_CONFIG_NAME);

    if (liveReport || !guardEnabled) {
        // Reporting wanted again — remove our entry so stock runs behave exactly as before.
        if (ourIndex >= 0) {
            entries.splice(ourIndex, 1);
            await writeGuardConfig(javaCfg, entries);
            if (defaultName === GUARD_CONFIG_NAME) {
                await javaCfg.update('test.defaultConfig', undefined, vscode.ConfigurationTarget.WorkspaceFolder);
            }
        }
        if (userInitiated) {
            vscode.window.showInformationMessage('SWAT TAF Runner: maas guard removed — Test Explorer runs use the stock configuration again.');
        }
        return;
    }

    const templatePath = await deriveNoMaasTemplate(extensionContext, folder);
    if (!templatePath) {
        console.warn('SWAT TAF Runner: maas guard not updated (no-maas template unavailable).');
        return;
    }
    const wantedVmArgs = [`-Dtaf.template=${templatePath}`, '-DliveReportEnabled=false'];
    if (testbenchName) {
        // Mirror the taf profile's testbench pin, so a stock run resolves (and locks) a concrete
        // bench instead of matching every CI bench and aborting in ResolveTestBenchMeta.
        // The single quotes must be backslash-escaped (see the note in TafRunner.runOneClass).
        wantedVmArgs.push(`-Dtestbench.name=${testbenchName}`,
            `-Dtestbench.expression=bench.nameMatches(\\'${testbenchName}\\')`);
    }
    const wantedEntry: Record<string, unknown> = {
        name: GUARD_CONFIG_NAME,
        workingDirectory: folder.uri.fsPath, // taf-run.sh parity: TAF runs from the repo root, not the project dir
        vmArgs: wantedVmArgs,
    };

    if (ourIndex >= 0) {
        entries[ourIndex] = wantedEntry;
    } else {
        if (defaultName && defaultName !== GUARD_CONFIG_NAME) {
            console.warn(`SWAT TAF Runner: java.test.defaultConfig is "${defaultName}" — not modifying your test configuration. ` +
                `Add "${wantedEntry.vmArgs}" to it manually to silence maas for stock runs.`);
            if (!guardConflictWarned) {
                guardConflictWarned = true;
                void vscode.window.showWarningMessage(
                    `SWAT TAF Runner: cannot apply the maas guard because java.test.defaultConfig is set to "${defaultName}". ` +
                    `Add "${(wantedEntry.vmArgs as string[]).join(' ')}" to that configuration (or clear java.test.defaultConfig) ` +
                    'and run "SWAT TAF Runner: Re-apply maas guard to Test Explorer runs" again.');
            }
            return;
        }
        // Entries from outer scopes (Machine/User settings) are copied verbatim into the
        // workspace-folder value: the folder scope shadows the outer value, so user entries stay
        // effective while our no-maas entry becomes the default and the quick-pick is suppressed.
        entries.push(wantedEntry);
    }

    const written = await writeGuardConfig(javaCfg, entries);
    let defaultWritten = false;
    if (defaultName !== GUARD_CONFIG_NAME) {
        await javaCfg.update('test.defaultConfig', GUARD_CONFIG_NAME, vscode.ConfigurationTarget.WorkspaceFolder);
        defaultWritten = true;
    }
    if (userInitiated) {
        vscode.window.showInformationMessage(`SWAT TAF Runner: maas guard ${written || defaultWritten ? 'applied' : 'already in place'} — ` +
            'all Test Explorer runs now start with the no-maas template.');
    } else if (written || defaultWritten) {
        console.log('SWAT TAF Runner: maas guard written to java.test.config (swat-taf-runner.liveReport=false).');
    }
}

/** Writes `java.test.config` only when the value actually changes. Returns whether it was written. */
async function writeGuardConfig(javaCfg: vscode.WorkspaceConfiguration, entries: Array<Record<string, unknown>>): Promise<boolean> {
    const next: unknown = entries.length === 0 ? undefined : entries.length === 1 ? entries[0] : entries;
    if (JSON.stringify(javaCfg.get<unknown>('test.config') ?? null) === JSON.stringify(next ?? null)) {
        return false;
    }
    await javaCfg.update('test.config', next, vscode.ConfigurationTarget.WorkspaceFolder);
    return true;
}

// ---------------------------------------------------------------------------
// Stock-profile TAF run detection
// ---------------------------------------------------------------------------

/**
 * Warns (once per workspace) when a TAF test is launched by the built-in stock profiles: those
 * ignore the `taf` profile and do not book/set up a test bench properly, so the test will not be
 * executed as expected even though the maas guard silences the reporter noise.
 */
function warnIfStockTafRun(extensionContext: vscode.ExtensionContext, session: vscode.DebugSession): void {
    try {
        const cfg = session.configuration;
        if (cfg?.type !== 'java' || cfg.mainClass !== STOCK_TESTNG_MAIN_CLASS) {
            return;
        }
        const args: unknown[] = Array.isArray(cfg.args) ? cfg.args : [];
        if (!args.includes('testng')) {
            return;
        }
        const classPaths: unknown[] = Array.isArray(cfg.classPaths) ? cfg.classPaths : [];
        if (!classPaths.some((entry) => typeof entry === 'string' && entry.includes('taf_tests'))) {
            return; // not the swat TAF test project
        }
        if (extensionContext.workspaceState.get<boolean>(STOCK_WARN_KEY)) {
            return;
        }
        void extensionContext.workspaceState.update(STOCK_WARN_KEY, true);
        const testName = args.find((arg): arg is string => typeof arg === 'string' && arg.includes('.')) ?? 'The selected test';
        void vscode.window.showWarningMessage(
            `"${testName}" was started with the stock "Run Tests" profile. TAF tests are only executed correctly with the ` +
            '"taf" profile — select it in the ▾ dropdown next to ▶ in the Testing view.',
            'OK');
    } catch (error) {
        console.warn('SWAT TAF Runner: stock-run detection failed', error);
    }
}

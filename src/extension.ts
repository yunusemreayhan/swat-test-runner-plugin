// SWAT TAF Test Runner
// Registers a Test Explorer run profile ("taf") on top of the unmodified
// vscjava.vscode-java-test extension, and launches SWAT TAF tests via
// `java -Dtaf.suite=<FQCN> ... com.ericsson.taf.Main` — the same entry point
// as scripts/taf-run.sh in the swat repo.

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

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

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------

export async function activate(_context: vscode.ExtensionContext): Promise<void> {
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

    const runner = new TafRunner(_context);
    api.registerTestProfile(PROFILE_NAME, vscode.TestRunProfileKind.Run, runner);
    api.registerTestProfile(PROFILE_NAME, vscode.TestRunProfileKind.Debug, runner);
    console.log('SWAT TAF Runner: registered "taf" run/debug profiles.');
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
            if (context.kind !== TestKind.TestNG) {
                vscode.window.showWarningMessage(
                    'SWAT TAF Runner only runs TestNG-based TAF tests. For JUnit unit tests use the built-in "Run Tests" profile.');
                this.finishEmitter.fire({ statusCode: 0 });
                return;
            }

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
    /**
     * Builds a maas-free TAF execution template by removing the MaasReporter block from the
     * repo's own templates/default.yaml (auto-tracks framework changes), writes it to the
     * extension's global storage, and returns its absolute path. Returns '' on failure
     * (caller then falls back to the stock template).
     */
    private async deriveNoMaasTemplate(workspaceFolder: vscode.WorkspaceFolder): Promise<string> {
        try {
            const source = path.join(workspaceFolder.uri.fsPath,
                'framework', 'taf_core', 'src', 'main', 'resources', 'templates', 'default.yaml');
            const yaml = await fs.promises.readFile(source, 'utf8');
            const stripped = stripMaasReporterBlock(yaml);
            if (stripped === null) {
                vscode.window.showWarningMessage(
                    'SWAT TAF Runner: could not strip MaasReporter from framework/taf_core templates/default.yaml — running with the stock template.');
                return '';
            }
            const dir = this.extensionContext.globalStorageUri.fsPath;
            await fs.promises.mkdir(dir, { recursive: true });
            const target = path.join(dir, 'default-no-maas.yaml');
            await fs.promises.writeFile(target, stripped, 'utf8');
            return target;
        } catch (error) {
            console.warn('SWAT TAF Runner: failed to derive no-maas template', error);
            vscode.window.showWarningMessage(
                'SWAT TAF Runner: could not generate the no-maas template — running with the stock template (maas 400 spam possible).');
            return '';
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
        const cfg = vscode.workspace.getConfiguration('swat-taf-runner');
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
            tafTemplate = await this.deriveNoMaasTemplate(context.workspaceFolder);
        }
        if (tafTemplate) {
            vmArgs.push(`-Dtaf.template=${tafTemplate}`);
        }
        if (testbenchName) {
            vmArgs.push(`-Dtestbench.name=${testbenchName}`, `-Dtestbench.expression=bench.nameMatches('${testbenchName}')`);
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

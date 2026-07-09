import * as vscode from 'vscode';

interface StackFrame {
  id: number;
  name: string;
  source?: { path?: string; name?: string; sourceReference?: number };
  line?: number;
  column?: number;
}

interface ThreadInfo {
  id: number;
  name: string;
}

interface ThreadStack {
  thread: ThreadInfo;
  frames: StackFrame[];
  truncated: boolean;
}

interface ParallelStacksData {
  sessionId: string;
  sessionName: string;
  stopped: boolean;
  stopReason?: string;
  threads: ThreadStack[];
  fetchedAt: string;
}

let currentPanel: vscode.WebviewPanel | undefined;
let currentData: ParallelStacksData | undefined;
let activeSession: vscode.DebugSession | undefined;
let isStopped = false;
let lastStopReason = '';

const MAX_FRAMES = 40;

export function activate(context: vscode.ExtensionContext) {
  console.log('Parallel Stacks extension activated');

  // Register commands
  context.subscriptions.push(
    vscode.commands.registerCommand('parallelStacks.show', () => {
      showParallelStacksPanel(context);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('parallelStacks.refresh', () => {
      if (currentPanel) {
        refreshStacks();
      } else {
        vscode.commands.executeCommand('parallelStacks.show');
      }
    })
  );

  // Track active debug session
  context.subscriptions.push(
    vscode.debug.onDidStartDebugSession((session) => {
      activeSession = session;
      isStopped = false;
      updateContext();
    })
  );

  context.subscriptions.push(
    vscode.debug.onDidTerminateDebugSession((session) => {
      if (activeSession && activeSession.id === session.id) {
        activeSession = undefined;
        isStopped = false;
        currentData = undefined;
        updateWebview();
      }
      updateContext();
    })
  );

  context.subscriptions.push(
    vscode.debug.onDidChangeActiveDebugSession((session) => {
      activeSession = session || undefined;
      if (!session) {
        isStopped = false;
      }
      updateContext();
    })
  );

  // Track stopped / continued via DebugAdapterTracker
  const trackerFactory: vscode.DebugAdapterTrackerFactory = {
    createDebugAdapterTracker(session: vscode.DebugSession) {
      return {
        onDidSendMessage: (message: any) => {
          if (message && message.type === 'event') {
            if (message.event === 'stopped') {
              isStopped = true;
              lastStopReason = message.body?.reason || 'paused';
              updateContext();
              // Auto-refresh the visualizer if open
              if (currentPanel) {
                // Small delay so threads are fully available
                setTimeout(() => refreshStacks(true), 120);
              }
            } else if (message.event === 'continued') {
              isStopped = false;
              updateContext();
              if (currentPanel) {
                // Clear or mark as running
                sendRunningState();
              }
            }
          }
        },
        onWillStopSession: () => {
          isStopped = false;
        }
      };
    }
  };

  context.subscriptions.push(
    vscode.debug.registerDebugAdapterTrackerFactory('*', trackerFactory)
  );

  // Also allow manual trigger on stack item change (some debuggers)
  context.subscriptions.push(
    vscode.debug.onDidChangeActiveStackItem(() => {
      if (currentPanel && activeSession && isStopped) {
        setTimeout(() => refreshStacks(true), 80);
      }
    })
  );

  updateContext();
}

function updateContext() {
  vscode.commands.executeCommand('setContext', 'parallelStacks.active', !!activeSession);
}

function showParallelStacksPanel(context: vscode.ExtensionContext) {
  const column = vscode.window.activeTextEditor
    ? vscode.window.activeTextEditor.viewColumn
    : undefined;

  if (currentPanel) {
    currentPanel.reveal(column);
    refreshStacks();
    return;
  }

  currentPanel = vscode.window.createWebviewPanel(
    'parallelStacks',
    'Parallel Stacks',
    column || vscode.ViewColumn.Beside,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: []
    }
  );

  currentPanel.webview.html = getWebviewContent(currentPanel.webview, context);

  currentPanel.webview.onDidReceiveMessage(
    async (message) => {
      switch (message.type) {
        case 'refresh':
          await refreshStacks();
          break;
        case 'openFrame':
          await openStackFrame(message.frame);
          break;
        case 'ready':
          // Initial load
          if (currentData) {
            updateWebview();
          } else {
            await refreshStacks();
          }
          break;
        case 'setMaxDepth':
          // Handled client side for now; could persist
          break;
      }
    },
    undefined,
    context.subscriptions
  );

  currentPanel.onDidDispose(() => {
    currentPanel = undefined;
  }, null, context.subscriptions);

  // Kick off initial data fetch
  setTimeout(() => refreshStacks(), 50);
}

async function refreshStacks(silent = false) {
  if (!currentPanel) return;

  const session = activeSession || vscode.debug.activeDebugSession;
  if (!session) {
    currentData = undefined;
    updateWebview();
    if (!silent) {
      vscode.window.showInformationMessage('No active debug session. Start debugging to see parallel stacks.');
    }
    return;
  }

  activeSession = session;

  try {
    // 1. Get threads
    const threadsResp = await session.customRequest('threads');
    const rawThreads: ThreadInfo[] = (threadsResp?.threads || []).map((t: any) => ({
      id: t.id,
      name: t.name || `Thread ${t.id}`
    }));

    if (rawThreads.length === 0) {
      currentData = makeEmptyData(session, 'No threads reported');
      updateWebview();
      return;
    }

    // 2. Fetch stack traces (limit concurrency a bit)
    const threadStacks: ThreadStack[] = [];
    const concurrency = 6;
    for (let i = 0; i < rawThreads.length; i += concurrency) {
      const batch = rawThreads.slice(i, i + concurrency);
      const promises = batch.map(async (thread) => {
        try {
          const stResp = await session.customRequest('stackTrace', {
            threadId: thread.id,
            startFrame: 0,
            levels: MAX_FRAMES
          });
          const frames: StackFrame[] = (stResp?.stackFrames || []).map((f: any) => ({
            id: f.id,
            name: f.name || '<unknown>',
            source: f.source,
            line: f.line,
            column: f.column
          }));
          const total = stResp?.totalFrames ?? frames.length;
          return {
            thread,
            frames,
            truncated: total > frames.length
          } as ThreadStack;
        } catch (e: any) {
          // Thread may be running or not stopped
          return {
            thread,
            frames: [],
            truncated: false
          } as ThreadStack;
        }
      });
      const results = await Promise.all(promises);
      threadStacks.push(...results);
    }

    // Filter out threads with no frames (they are running)
    const stoppedThreads = threadStacks.filter(ts => ts.frames.length > 0);

    currentData = {
      sessionId: session.id,
      sessionName: session.name,
      stopped: isStopped || stoppedThreads.length > 0,
      stopReason: lastStopReason,
      threads: stoppedThreads.length > 0 ? stoppedThreads : threadStacks,
      fetchedAt: new Date().toLocaleTimeString()
    };

    updateWebview();
  } catch (err: any) {
    console.error('Parallel Stacks refresh error:', err);
    currentData = makeEmptyData(session, `Failed to retrieve stacks: ${err?.message || err}`);
    updateWebview();
    if (!silent) {
      vscode.window.showWarningMessage(`Parallel Stacks: ${err?.message || 'Could not retrieve thread stacks.'}`);
    }
  }
}

function makeEmptyData(session: vscode.DebugSession, reason: string): ParallelStacksData {
  return {
    sessionId: session.id,
    sessionName: session.name,
    stopped: isStopped,
    stopReason: lastStopReason,
    threads: [],
    fetchedAt: new Date().toLocaleTimeString()
  };
}

function sendRunningState() {
  if (!currentPanel || !currentData) return;
  currentData.stopped = false;
  updateWebview();
}

function updateWebview() {
  if (!currentPanel) return;
  currentPanel.webview.postMessage({
    type: 'update',
    data: currentData
  });
}

async function openStackFrame(frame: any) {
  if (!frame) return;

  try {
    if (frame.source && frame.source.path) {
      const uri = vscode.Uri.file(frame.source.path);
      const line = Math.max(0, (frame.line || 1) - 1);
      const col = Math.max(0, (frame.column || 1) - 1);
      const range = new vscode.Range(line, col, line, col + 1);

      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc, {
        selection: range,
        preview: true,
        viewColumn: vscode.ViewColumn.Active
      });
    } else if (frame.source && frame.source.sourceReference) {
      // Some adapters use sourceReference (e.g. for runtime only sources)
      vscode.window.showInformationMessage('Source is only available via the debug adapter (sourceReference).');
    } else {
      vscode.window.showInformationMessage('No source location available for this frame.');
    }
  } catch (e: any) {
    vscode.window.showWarningMessage(`Could not open source: ${e?.message || e}`);
  }
}

function getWebviewContent(webview: vscode.Webview, context: vscode.ExtensionContext): string {
  // Self-contained HTML + CSS + JS. Uses VS Code theme variables.
  return /*html*/ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} https:; script-src 'unsafe-inline'; style-src 'unsafe-inline';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Parallel Stacks</title>
<style>
:root {
  --bg: var(--vscode-editor-background, #1e1e1e);
  --fg: var(--vscode-editor-foreground, #d4d4d4);
  --border: var(--vscode-panel-border, #3c3c3c);
  --accent: var(--vscode-focusBorder, #007fd4);
  --muted: var(--vscode-descriptionForeground, #8a8a8a);
  --button-bg: var(--vscode-button-background, #0e639c);
  --button-fg: var(--vscode-button-foreground, #ffffff);
  --frame-bg: var(--vscode-editor-lineHighlightBackground, rgba(255,255,255,0.04));
  --frame-hover: var(--vscode-list-hoverBackground, rgba(255,255,255,0.08));
  --thread-h: var(--vscode-activityBarBadge-background, #007acc);
}
html, body {
  height: 100%;
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--fg);
  font-family: var(--vscode-font-family, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
  font-size: 13px;
}
#root {
  display: flex;
  flex-direction: column;
  height: 100%;
}
.toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  background: var(--vscode-sideBar-background, #252526);
  border-bottom: 1px solid var(--border);
  flex-wrap: wrap;
}
.toolbar button, .toolbar select {
  background: var(--vscode-button-secondaryBackground, #3a3a3a);
  color: var(--vscode-button-secondaryForeground, #fff);
  border: 1px solid var(--border);
  padding: 4px 10px;
  border-radius: 3px;
  cursor: pointer;
  font-size: 12px;
  height: 28px;
}
.toolbar button:hover {
  background: var(--vscode-button-secondaryHoverBackground, #454545);
}
.toolbar button.primary {
  background: var(--button-bg);
  color: var(--button-fg);
  border-color: var(--accent);
}
.status {
  margin-left: auto;
  font-size: 11px;
  color: var(--muted);
  padding-right: 4px;
}
.main {
  flex: 1;
  overflow: auto;
  padding: 12px;
}
.empty-state {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100%;
  color: var(--muted);
  flex-direction: column;
  gap: 8px;
  text-align: center;
}
.empty-state .big {
  font-size: 15px;
  color: var(--fg);
}
#viz {
  min-width: 0;
}

/* Dedicated scroller for the diagram so the horizontal scrollbar is always at the bottom
   of the *visible panel area*, not pushed to the bottom of a tall stack table.
   We use max-height (leaving room for the tip text) + overflow:auto so the h-scrollbar
   lives at the bottom of the visible diagram region. */
.diagram-scroller {
  max-height: calc(100vh - 90px); /* toolbar (~35px) + tip + margins/padding */
  overflow: auto;
  width: 100%;
  box-sizing: border-box;
  scrollbar-gutter: stable;
}
.thread-columns {
  display: flex;
  gap: 1px;
  align-items: flex-end; /* bottom align the stacks */
  padding-bottom: 12px;
}
.thread-col {
  flex: 0 0 192px;
  min-width: 192px;
  max-width: 192px;
  border: 1px solid var(--border);
  border-radius: 4px;
  overflow: hidden;
  background: var(--vscode-sideBar-background, #252526);
  display: flex;
  flex-direction: column;
}
.thread-header {
  background: var(--thread-h);
  color: white;
  padding: 4px 8px;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  border-bottom: 1px solid var(--border);
}
.thread-frames {
  display: flex;
  flex-direction: column-reverse; /* so index 0 (top frame) is visually on top */
  flex: 1;
}
.frame {
  padding: 4px 6px;
  border-bottom: 1px solid var(--border);
  background: var(--frame-bg);
  font-size: 11px;
  line-height: 1.3;
  cursor: pointer;
  user-select: none;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.frame:last-child {
  border-bottom: none;
}
.frame:hover {
  background: var(--frame-hover);
}
.frame .func {
  font-weight: 500;
  color: var(--fg);
  word-break: break-word;
}
.frame .loc {
  color: var(--muted);
  font-size: 10px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.merged {
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: center;
  text-align: center;
  padding: 4px 6px;
  border-bottom: 1px solid var(--border);
  background: var(--frame-bg);
  font-size: 11px;
  cursor: pointer;
  user-select: none;
}
.merged:hover {
  background: var(--frame-hover);
}
.merged .func {
  font-weight: 500;
}
.merged .meta {
  font-size: 10px;
  color: var(--muted);
}
.depth-row {
  display: flex;
  gap: 1px;
  margin-bottom: 1px;
}
.depth-row:last-child {
  margin-bottom: 0;
}
.stack-table {
  border-collapse: collapse;
  width: auto;
  min-width: 100%;
  table-layout: fixed;
  border: 1px solid var(--border);
}
.stack-table th,
.stack-table td {
  box-sizing: border-box;
  min-width: 150px;
  vertical-align: top;
}
.stack-table th,
.stack-table td {
  border: 1px solid var(--border);
  /* Stronger vertical lines between threads make column boundaries easy to follow when scanning many threads */
  border-right: 1px solid var(--border);
}
.stack-table td {
  padding: 0;
  background: var(--frame-bg);
}

/* Subtle zebra striping on rows helps track a single depth across many threads */
.stack-table tr:not(:first-child):nth-child(even) td {
  background: var(--vscode-editor-lineHighlightBackground, rgba(255,255,255,0.06));
}

.stack-table td.merged-cell {
  background: var(--frame-bg);
  padding: 4px 6px;
  font-size: 11px;
  cursor: pointer;
  text-align: center;
  white-space: normal;
  word-break: break-word;
  overflow-wrap: break-word;
}
.stack-table td.merged-cell:hover {
  background: var(--frame-hover);
}

/* Make merged regions slightly more distinct */
.stack-table td.merged-cell .thread-count {
  display: inline-block;
  background: var(--vscode-badge-background, #007acc);
  color: var(--vscode-badge-foreground, #fff);
  font-size: 9px;
  padding: 1px 5px;
  border-radius: 3px;
  margin-top: 3px;
  line-height: 1;
}

.stack-table .func-name {
  font-weight: 500;
  line-height: 1.25;
  word-break: break-word;
  overflow-wrap: break-word;
}
.stack-table .loc {
  font-size: 10px;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.controls {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 8px;
  font-size: 12px;
}
.controls label {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--muted);
}
input[type="range"] {
  accent-color: var(--accent);
}
.view-mode {
  display: flex;
  border: 1px solid var(--border);
  border-radius: 3px;
  overflow: hidden;
}
.view-mode button {
  border: none;
  background: transparent;
  padding: 3px 9px;
  color: var(--fg);
  cursor: pointer;
}
.view-mode button.active {
  background: var(--vscode-list-activeSelectionBackground, #094771);
  color: var(--vscode-list-activeSelectionForeground, #fff);
}
.grouped {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-bottom: 20px; /* ensure the last group is fully visible above the tip */
}
.group {
  border: 1px solid var(--border);
  border-radius: 4px;
  overflow: hidden;
  box-shadow: 0 1px 3px var(--vscode-widget-shadow, rgba(0,0,0,0.15));
}
.group-header {
  background: var(--vscode-sideBarSectionHeader-background, #2d2d2d);
  padding: 4px 10px;
  font-size: 12px;
  display: flex;
  align-items: center;
  gap: 8px;
  border-bottom: 1px solid var(--border);
}
.group-header .count {
  background: var(--thread-h);
  color: #fff;
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 3px;
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(0,0,0,0.2);
}
.group-frames {
  padding: 4px 8px;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.group-frame {
  padding: 2px 4px;
  font-size: 11px;
  cursor: pointer;
}
.group-frame:hover {
  background: var(--frame-hover);
}
</style>
</head>
<body>
<div id="root">
  <div class="toolbar">
    <button id="btnRefresh" class="primary">↻ Refresh</button>
    <div class="view-mode">
      <button id="modeDiagram" class="active">Thread Diagram</button>
      <button id="modeGrouped">Grouped Stacks</button>
    </div>
    <label>
      Max depth
      <input id="depthSlider" type="range" min="3" max="40" step="1" value="18">
      <span id="depthValue">18</span>
    </label>
    <button id="btnCopy">Copy as text</button>
    <div class="status" id="statusBar">No data</div>
  </div>

  <div class="main">
    <div id="empty" class="empty-state" style="display:none">
      <div class="big">No parallel stacks to show</div>
      <div>Start a debug session and pause execution.<br>Works with Node.js, Python, .NET, Go, and other DAP debuggers.</div>
    </div>
    <div id="running" class="empty-state" style="display:none">
      <div class="big">Program is running</div>
      <div>Pause the debugger (or hit a breakpoint) to visualize thread stacks.</div>
    </div>
    <div id="viz"></div>
    <div id="tip" style="margin-top:14px;font-size:11px;color:var(--muted);line-height:1.4;max-width:820px;">
      Tip: Click any frame to open its source. Use "Grouped Stacks" to see how many threads share an identical call stack. Works best when the program is paused.
    </div>
  </div>
</div>

<script>
(function() {
  const vscode = acquireVsCodeApi();
  let currentData = null;
  let viewMode = 'diagram'; // 'diagram' | 'grouped'
  let maxDepth = 18;

  const btnRefresh = document.getElementById('btnRefresh');
  const btnCopy = document.getElementById('btnCopy');
  const modeDiagram = document.getElementById('modeDiagram');
  const modeGrouped = document.getElementById('modeGrouped');
  const depthSlider = document.getElementById('depthSlider');
  const depthValue = document.getElementById('depthValue');
  const viz = document.getElementById('viz');
  const emptyEl = document.getElementById('empty');
  const runningEl = document.getElementById('running');
  const statusBar = document.getElementById('statusBar');

  btnRefresh.addEventListener('click', () => {
    vscode.postMessage({ type: 'refresh' });
  });
  btnCopy.addEventListener('click', () => {
    if (!currentData || !currentData.threads.length) return;
    copyStacksAsText();
  });

  modeDiagram.addEventListener('click', () => setViewMode('diagram'));
  modeGrouped.addEventListener('click', () => setViewMode('grouped'));

  depthSlider.addEventListener('input', () => {
    maxDepth = parseInt(depthSlider.value, 10);
    depthValue.textContent = String(maxDepth);
    if (currentData) render();
  });

  function setViewMode(mode) {
    viewMode = mode;
    modeDiagram.classList.toggle('active', mode === 'diagram');
    modeGrouped.classList.toggle('active', mode === 'grouped');
    if (currentData) render();
  }

  function updateStatus() {
    if (!currentData) {
      statusBar.textContent = 'No active debug session';
      return;
    }
    const n = currentData.threads.length;
    const when = currentData.fetchedAt ? ' • ' + currentData.fetchedAt : '';
    const state = currentData.stopped ? 'paused' : 'running';
    statusBar.textContent = currentData.sessionName + ' — ' + n + ' thread(s) • ' + state + when;
  }

  function render() {
    viz.innerHTML = '';
    emptyEl.style.display = 'none';
    runningEl.style.display = 'none';

    if (!currentData) {
      emptyEl.style.display = 'flex';
      updateStatus();
      return;
    }
    if (!currentData.stopped && currentData.threads.length === 0) {
      runningEl.style.display = 'flex';
      updateStatus();
      return;
    }
    if (currentData.threads.length === 0) {
      emptyEl.style.display = 'flex';
      updateStatus();
      return;
    }

    updateStatus();

    if (viewMode === 'diagram') {
      renderDiagram();
    } else {
      renderGrouped();
    }
  }

  function truncateFrames(frames) {
    if (!frames || frames.length === 0) return [];
    // frames[0] is top/current frame in DAP
    return frames.slice(0, maxDepth);
  }

  function renderDiagram() {
    const threads = currentData.threads.map(t => ({
      ...t,
      frames: truncateFrames(t.frames)
    })).filter(t => t.frames.length > 0);

    if (threads.length === 0) {
      viz.innerHTML = '<div class="empty-state"><div class="big">No stack frames available</div></div>';
      return;
    }

    // Build reversed (bottom = oldest frame) for alignment
    const reversed = threads.map(t => ({
      thread: t.thread,
      frames: [...t.frames].reverse(), // index 0 = bottom/oldest
      origFrames: t.frames
    }));

    const maxLen = Math.max(...reversed.map(r => r.frames.length), 1);

    // Build rows from bottom (row 0 = oldest) to top
    const rows = [];
    for (let depth = 0; depth < maxLen; depth++) {
      const rowThreads = reversed.map(r => r.frames[depth]);
      rows.push(rowThreads);
    }
    // rows[0] = bottom row of viz (oldest frames)

    // We will render a table. Each <tr> is one depth level.
    // We merge consecutive identical frames horizontally using colspan.

    const table = document.createElement('table');
    table.className = 'stack-table';

    // Header row: thread names
    const headerTr = document.createElement('tr');
    for (let i = 0; i < reversed.length; i++) {
      const th = document.createElement('th');
      th.style.cssText = 'border:1px solid var(--border);border-bottom:2px solid var(--accent);background:var(--vscode-sideBarSectionHeader-background,#2d2d2d);padding:4px 6px;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:160px;';
      th.innerHTML = \`<strong>\${escapeHtml(reversed[i].thread.name)}</strong><div style="font-size:9px;color:var(--muted);">Thread \${reversed[i].thread.id}</div>\`;
      headerTr.appendChild(th);
    }
    table.appendChild(headerTr);

    // Now for each row (from top-of-table = deepest/oldest to bottom-of-table = current frame? Wait:
    // We want the top of the visual stacks to be the most recent frame.
    // Since we reversed, rows[0] = oldest -> we want to render rows from last to first.

    for (let r = rows.length - 1; r >= 0; r--) {
      const rowData = rows[r]; // array, one entry per thread column, or undefined
      const tr = document.createElement('tr');

      let c = 0;
      while (c < rowData.length) {
        const frame = rowData[c];
        if (!frame) {
          // empty cell for this thread at this depth
          const td = document.createElement('td');
          td.style.cssText = 'border:1px solid var(--border);background:transparent;height:28px;';
          tr.appendChild(td);
          c++;
          continue;
        }

        // Count how many consecutive identical
        let span = 1;
        while (c + span < rowData.length &&
               rowData[c + span] &&
               framesEqual(rowData[c + span], frame)) {
          span++;
        }

        const td = document.createElement('td');
        td.colSpan = span;
        td.className = 'merged-cell';

        const func = frame.name || '<unknown>';
        let loc = '';
        if (frame.line != null) {
          const file = (frame.source && (frame.source.name || frame.source.path)) ? (frame.source.name || frame.source.path.split(/[\\/]/).pop()) : '';
          loc = file ? \`\${file}:\${frame.line}\` : \`line \${frame.line}\`;
        }
        const count = span > 1 ? \`<div class="thread-count">\${span} threads</div>\` : '';

        td.innerHTML = \`
          <div class="func-name">\${escapeHtml(func)}</div>
          \${loc ? \`<div class="loc">\${escapeHtml(loc)}</div>\` : ''}
          \${count}
        \`;
        td.title = func + (loc ? ' — ' + loc : '');

        // Click handler: use representative frame (first of the group)
        td.addEventListener('click', () => {
          vscode.postMessage({ type: 'openFrame', frame });
        });

        tr.appendChild(td);
        c += span;
      }
      table.appendChild(tr);
    }

    // Note: the LAST row in table will be the most recent frames (current)
    // We can add a small label row at the very bottom of table indicating "current frame"
    const footerTr = document.createElement('tr');
    const footerTd = document.createElement('td');
    footerTd.colSpan = reversed.length;
    footerTd.style.cssText = 'text-align:center;font-size:9px;color:var(--muted);padding:3px 2px;border-top:1px solid var(--border);background:var(--vscode-sideBar-background,#252526);';
    footerTd.textContent = '↑ current frame (top of each stack)';
    footerTr.appendChild(footerTd);
    table.appendChild(footerTr);

    const container = document.createElement('div');
    container.className = 'diagram-scroller';
    container.appendChild(table);
    viz.appendChild(container);
  }

  function framesEqual(a, b) {
    if (!a || !b) return false;
    if (a.name !== b.name) return false;
    if ((a.line || 0) !== (b.line || 0)) return false;
    const pa = (a.source && (a.source.path || a.source.name)) || '';
    const pb = (b.source && (b.source.path || b.source.name)) || '';
    return pa === pb;
  }

  function renderGrouped() {
    const threads = currentData.threads.map(t => ({
      ...t,
      frames: truncateFrames(t.frames)
    })).filter(t => t.frames.length > 0);

    // Key by the full stack signature
    const groups = new Map(); // key -> {frames, threads: [...]}

    for (const ts of threads) {
      const key = ts.frames.map(f => frameSig(f)).join('||');
      if (!groups.has(key)) {
        groups.set(key, { frames: ts.frames, threads: [] });
      }
      groups.get(key).threads.push(ts.thread);
    }

    const container = document.createElement('div');
    container.className = 'grouped';

    // Sort by number of threads desc
    const sorted = Array.from(groups.values()).sort((a, b) => b.threads.length - a.threads.length);

    for (const g of sorted) {
      const div = document.createElement('div');
      div.className = 'group';

      const header = document.createElement('div');
      header.className = 'group-header';
      header.innerHTML = \`<span class="count">\${g.threads.length}</span> <span>thread\${g.threads.length > 1 ? 's' : ''}</span>\`;
      div.appendChild(header);

      const framesDiv = document.createElement('div');
      framesDiv.className = 'group-frames';

      g.frames.forEach((f, idx) => {
        const fdiv = document.createElement('div');
        fdiv.className = 'group-frame';
        const func = escapeHtml(f.name || '<unknown>');
        let loc = '';
        if (f.line != null) {
          const file = (f.source && (f.source.name || f.source.path)) ? (f.source.name || f.source.path.split(/[\\/]/).pop()) : '';
          loc = file ? \`\${escapeHtml(file)}:\${f.line}\` : \`line \${f.line}\`;
        }
        fdiv.innerHTML = \`<span style="font-weight:500">\${func}</span> \${loc ? '<span style="color:var(--muted)">— ' + loc + '</span>' : ''}\`;
        fdiv.title = 'Click to go to source';
        fdiv.addEventListener('click', () => {
          vscode.postMessage({ type: 'openFrame', frame: f });
        });
        framesDiv.appendChild(fdiv);
      });

      div.appendChild(framesDiv);

      // Thread ids footer
      const footer = document.createElement('div');
      footer.style.cssText = 'padding:2px 8px 6px;font-size:10px;color:var(--muted);';
      footer.textContent = g.threads.map(th => th.name || ('#' + th.id)).join(', ');
      div.appendChild(footer);

      container.appendChild(div);
    }

    viz.appendChild(container);
  }

  function frameSig(f) {
    const loc = f.line ? ':' + f.line : '';
    const file = (f.source && (f.source.path || f.source.name)) || '';
    return (f.name || '?') + '|' + file + loc;
  }

  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function copyStacksAsText() {
    let text = 'Parallel Stacks — ' + (currentData.sessionName || '') + '\\n';
    text += 'Generated: ' + currentData.fetchedAt + '\\n\\n';

    for (const ts of currentData.threads) {
      text += 'Thread ' + ts.thread.id + ' (' + ts.thread.name + ')\\n';
      const frames = truncateFrames(ts.frames);
      frames.forEach((f, i) => {
        let loc = '';
        if (f.line != null) {
          const file = (f.source && (f.source.name || f.source.path)) ? (f.source.name || f.source.path.split(/[\\/]/).pop()) : '';
          loc = ' at ' + (file || '') + ':' + f.line;
        }
        text += '  ' + '#'.padEnd(2) + (frames.length - i) + '  ' + (f.name || '<unknown>') + loc + '\\n';
      });
      text += '\\n';
    }
    navigator.clipboard.writeText(text).then(() => {
      const orig = btnCopy.textContent;
      btnCopy.textContent = 'Copied!';
      setTimeout(() => btnCopy.textContent = orig, 1400);
    }).catch(() => {
      // fallback
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    });
  }

  // Receive messages from extension
  window.addEventListener('message', event => {
    const msg = event.data;
    if (msg.type === 'update') {
      currentData = msg.data;
      // Auto switch to reasonable depth if many frames
      if (currentData && currentData.threads.length) {
        const longest = Math.max(...currentData.threads.map(t => t.frames.length));
        if (longest > 0) {
          const suggested = Math.min(28, Math.max(8, longest));
          if (Math.abs(suggested - maxDepth) > 6) {
            maxDepth = suggested;
            depthSlider.value = String(maxDepth);
            depthValue.textContent = String(maxDepth);
          }
        }
      }
      render();
    }
  });

  // Boot
  depthValue.textContent = String(maxDepth);
  depthSlider.value = String(maxDepth);

  // Tell extension we are ready
  vscode.postMessage({ type: 'ready' });
})();
</script>
</body>
</html>`;
}

export function deactivate() {}

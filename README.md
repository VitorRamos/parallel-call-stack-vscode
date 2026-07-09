# Parallel Stacks for VS Code

<p align="center">
  <img src="media/icon.png" alt="Parallel Stacks icon" width="128" height="128" />
</p>

<p align="center">
  <strong>A Visual Studio–style Parallel Stacks window for VS Code.</strong><br />
  See every thread’s call stack at once — and where those stacks converge or diverge.
</p>

<p align="center">
  <img src="media/banner.png" alt="Parallel Stacks banner" width="800" />
</p>

---

## Why Parallel Stacks?

When you pause a multi-threaded program, the Call Stack panel shows **one** thread at a time. Parallel Stacks shows **all** of them together:

- Spot which threads are doing the same work
- See where shared code paths merge
- Jump from any frame straight to source

Inspired by the Parallel Stacks window in Visual Studio.

## Features

| Feature | Description |
|--------|-------------|
| **Thread Diagram** | One column per thread. Frames align from oldest (bottom) to current (top). Consecutive threads that share a frame at the same depth are **merged** into a wider cell. |
| **Grouped Stacks** | Groups threads with identical full call stacks and shows the thread count per signature. |
| **Source navigation** | Click any frame to open that file and line in the editor. |
| **Live updates** | Auto-refreshes whenever the debugger stops. Manual refresh available anytime. |
| **Debugger-agnostic** | Works with any DAP adapter: Node.js / worker_threads, Python (debugpy), C/C++ (CodeLLDB, cppdbg), C# / .NET, Go (Delve), Rust, and more. |
| **Toolbar + shortcut** | Debug toolbar button while debugging, plus `Ctrl+Alt+S` / `Cmd+Alt+S`. |

## Install

### From the Marketplace (recommended)

Search for **Parallel Stacks** in the Extensions view (`Ctrl+Shift+X` / `Cmd+Shift+X`), or install from the command line:

```bash
code --install-extension vitorramos.parallel-stacks
```

### From a VSIX

```bash
code --install-extension parallel-stacks-0.1.0.vsix
```

## Quick start

1. Start debugging a multi-threaded or concurrent program.
2. Pause execution (breakpoint, `debugger` statement, or the Pause button).
3. Open the view in any of these ways:
   - **Command Palette** → `Parallel Stacks: Show Parallel Stacks`
   - **Debug toolbar** → list-tree icon
   - **Shortcut** → `Ctrl+Alt+S` (Windows/Linux) or `Cmd+Alt+S` (macOS)
4. Switch between **Thread Diagram** and **Grouped Stacks**, adjust **Max depth**, or **Copy** stacks as text.

## Requirements

- VS Code **1.80** or later  
- A debug adapter that implements the standard DAP `threads` and `stackTrace` requests (most do)

## Tips

- Prefer pausing at a shared helper or lock when you want to see wide merges.
- Raise **Max depth** for deep stacks (e.g. recursive workers); lower it for a compact overview.
- Threads that are still running may report no frames — only stopped threads with stacks appear.
- For large thread counts (50+), use the horizontal scrollbar or Grouped Stacks view.

## Limitations

- Maximum depth fetched per thread is **40** frames (UI slider controls how many are shown).
- Dynamic languages may report slightly different frame names or omit source paths.
- Source-only-via-`sourceReference` frames cannot always open a file on disk.

## Development

```bash
git clone https://github.com/VitorRamos/parallel-call-stack-vscode.git
cd parallel-call-stack-vscode
npm install
npm run watch   # or: npm run compile
```

Press **F5** to launch an Extension Development Host, then debug any multi-threaded program and run **Parallel Stacks: Show Parallel Stacks**.

### Package a VSIX locally

```bash
npm install
npm run package   # produces parallel-stacks-0.1.0.vsix
```

### Publish

Requires a [Visual Studio Marketplace](https://marketplace.visualstudio.com/manage) publisher and a Personal Access Token:

```bash
npx vsce login vitorramos
npm run publish
```

Or publish to Open VSX:

```bash
npx ovsx publish parallel-stacks-0.1.0.vsix -p <token>
```

## License

[MIT](LICENSE) © Vitor Ramos

## Credits

Inspired by the **Parallel Stacks** window in Microsoft Visual Studio.

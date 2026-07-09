# Changelog

All notable changes to the **Parallel Stacks** extension are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [0.1.0] — 2026-06-15

### Added

- **Thread Diagram** view: columns per thread with bottom-aligned stacks and automatic merge of identical frames across consecutive threads
- **Grouped Stacks** view: collapse threads that share an identical call stack signature
- Click any frame to open its source location in the editor
- Auto-refresh when the debugger stops (breakpoint, pause, exception)
- Manual refresh, max-depth slider, and copy-stacks-as-text
- Debug toolbar button while a session is active
- Keyboard shortcut: `Ctrl+Alt+S` / `Cmd+Alt+S` (while debugging)
- Works with any DAP-compatible debugger (Node, Python, C/C++, C#, Go, Rust, …)

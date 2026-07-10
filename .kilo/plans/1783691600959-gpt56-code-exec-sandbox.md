# Micro-SaaS Play: `cage` — Safe Execution Runtime for Code-Writing Agents

> Source signal (scanned Jul 10, 2026): OpenAI shipped GPT-5.6 (Sol/Terra/Luna) on Jul 9, 2026. Headline
> breaking change per Towards AI / TechPP: **"GPT-5.6 Stopped Calling Tools One at a Time — It Writes Code Now,
> and Cut Tokens 63.5%"** + OpenAI's new "ChatGPT Work" agent + Bun's full Zig→Rust rewrite driven by code-gen.
> The model is no longer a *function-caller*; it is a *code-generator*. Every tool-use framework on the
> market (LangChain tools, OpenAI tool schemas, MCP servers) was built for the old paradigm.

---

## 1. The Market Play

**The breaking release.** GPT-5.6 flips the agent loop. Instead of the model emitting
`tool_call: web_search(q)` and the runtime executing it, the model emits a *program* that imports your
tools and orchestrates them itself. This is ~63% cheaper in tokens and dramatically more capable — but it
breaks every integration built on JSON tool schemas.

**The gap it creates (same morning, dev forums).** There is no fast, dependency-free, locally-runnable
sandbox that:
1. Lets generated code *import and call your real tools* (with real creds) without giving it filesystem/network/root,
2. Enforces hard wall-clock / memory / CPU / network-egress limits,
3. Captures stdout, return value, exceptions, and timing in a normalized struct,
4. Runs on a dev laptop or in CI — no Docker daemon, no gVisor, no cloud vendor lock-in.

Existing options are too heavy or too locked: E2B/Jupyter are containerized cloud services; OpenAI's Code
Interpreter is API-bound; `exec()` is unsafe. **This is the morning people start complaining about it.**

**Positioning line:** *"The execution runtime for the post-tool-call era. Drop `cage` in front of any
code-writing model. It runs the agent's code — not yours — safely, fast, and offline."*

---

## 2. The MVP Core (the engine — no UI)

Single, zero-dependency Python module: **`cage`**. A capability-constrained code-execution engine.

```python
from cage import Sandbox, Tool

def web_search(q: str) -> list: ...      # runs in PARENT (real creds/network)
def sql(q: str) -> list: ...             # runs in PARENT

sandbox = Sandbox(
    tools=[Tool(web_search), Tool(sql)],
    limits=dict(wall_ms=5000, memory_mb=256, cpu_pct=80, network="deny"),
)
res = sandbox.run('''
import cage
r = cage.tools.web_search("openai gpt-5.6")
print("hits:", len(r))
cage.ret(r[:3])
''')

assert res.ok and res.value and res.stdout.startswith("hits:")
```

**Engine contract (what "highly optimized" means here):**
- **Isolation** — worker spawned via `multiprocessing` with `unshare(CLONE_NEWNET)` (no network unless allowlisted),
  `resource.setrlimit` for `RLIMIT_AS`/`RLIMIT_CPU`/`RLIMIT_FSIZE`, `prctl(PR_SET_PDEATHSIG)` + parent watchdog.
- **Tool bridge** — registered tools execute in the *parent* process (real credentials, real network), called via
  a strict allowlist over a bidirectional pipe; only serialized args/results cross the boundary. Generated code
  can never see credentials or the host FS.
- **Capture** — stdout redirected through an `os.pipe` fd; final value captured by lightweight AST rewrite that
  injects `cage.ret(...)`; exceptions serialized back as structured `Error`.
- **Telemetry** — wall time, peak RSS read from `/proc/<pid>/status`, approximate token cost estimate on return.
- **Zero deps** — stdlib only (`os`, `sys`, `resource`, `multiprocessing`, `ast`, `signal`, `ctypes`). No Docker, no external services.

`Result` shape: `{ ok: bool, value: Any, stdout: str, error: Error|None, ms: int, mem_mb: float }`.

---

## 3. The Distribution Hook

- **PyPI package `cage`** — `pip install cage`. Keywords engineered for the exact searches happening today:
  *"gpt-5.6 code execution sandbox"*, *"safe llm code interpreter python"*, *"run agent generated code locally"*,
  *"openai code writing agent runtime"*. README leads with the GPT-5.6 shift in the first paragraph.
- **GitHub Action `cage-run`** — executes agent-generated snippets in CI as a security gate; this rides the
  `#actions` trending surfaces and gives instant stars from devs testing the new model.
- **One-file CLI** — `cage run agent.py` for quick local loops, plus a 40-line `examples/gpt56_loop.py`
  showing a raw `openai` SDK call → `cage.run()` with no framework.

Traction mechanic: post the `examples/gpt56_loop.py` as a GitHub Gist + HN/Reddit "I built the missing
runtime for GPT-5.6's code mode in 200 lines of stdlib" the morning of the drop.

---

## 4. The Professional Advantage

Committing `cage` to a public repo the week GPT-5.6 lands = a portfolio piece that solves a *live, trending*
problem. While peers ship todo-list clones, this is production-grade middleware (process isolation, resource
limits, tool bridging) that the model's own users need *that day*. It demonstrates systems-level skill
(seccomp/namespaces/rlimits), not just API glue — and it compounds: every code-writing model release
(Grok 4.5, Muse Spark 1.1, Claude Fable 5) is another inbound search for the same runtime.

---

## 5. The Coding Puzzle (build-to-ship spec)

**Goal:** Implement `cage` so the snippet in §2 passes. Acceptable scope = engine + `Sandbox`/`Tool`/`Result` +
one example loop. No UI, no network server, no Docker.

**Acceptance criteria:**
1. `Sandbox.run(code)` executes `code` in an isolated worker; generated code can `import cage` and call
   `cage.tools.<name>(...)` and `cage.ret(...)`.
2. Tool functions are invoked in the parent; their results are returned into the worker. Worker cannot read
   parent source, env, or filesystem outside the bridge.
3. Limits are enforced: kill + `Result(ok=False, error=Timeout|OOM)` on wall-time / memory breach.
4. `network="deny"` blocks egress (loopback optional); `network="allow"` permits it.
5. `Result` always populated with `stdout`, `value`, `error`, `ms`, `mem_mb`.
6. 100% stdlib; `pip install cage` works on Linux with no native build.

**Stretch (post-MVP):** WASM backend (`wasmtime` optional extra) for cross-platform isolation; `cage bench`
microbenchmark; structured-logging adapter for agent traces.

**Suggested file layout:**
```
cage/__init__.py        # public: Sandbox, Tool, Result
cage/worker.py          # isolated executor + rlimits/seccomp/unshare
cage/bridge.py          # parent<->child tool-call pipe protocol
cage/limits.py          # watchdog + /proc RSS reader
cage/astcap.py          # ret() injection + value capture
examples/gpt56_loop.py  # raw openai SDK -> cage.run()
tests/test_sandbox.py   # timeout / oom / tool bridge / capture
```

---

## 6. Build Architecture (how we actually build it)

**Process model (the hard part — get this right first):**
```
parent (cage)                         worker (unshared, rlimited)
─────────────                         ───────────────────────────
registers Tool fns  ──pipe(req)──▶   generated code calls cage.tools.f()
   ▲  exec f() in parent                  │ (no creds, no host FS)
   └──pipe(res)──  result  ◀─────────────┘
watchdog kills worker on wall_ms breach
/proc/<pid>/status polled for peak RSS
```
- Worker spawned with `multiprocessing.Process`; in `worker.py` entry we call
  `ctypes`→`libc.unshare(CLONE_NEWNET)` (deny egress), `resource.setrlimit(RLIMIT_AS, memory_mb)`,
  `signal.prctl(PR_SET_PDEATHSIG, SIGKILL)`, then `exec`-style run of the AST-rewritten code.
- Tool calls never leave the parent. The worker sends `(tool_name, args, kwargs)`; parent validates
  `tool_name` against the registered allowlist, calls the real fn, sends back a pickled result.
- stdout: parent replaces worker fd 1 with an `os.pipe` read end captured line-by-line.

**Module responsibilities:**
- `limits.py` — `Watchdog` thread (wall-clock), `peak_rss(pid)` reader, `Timeout`/`OOM` sentinels.
- `worker.py` — `spawn(code, bridge, limits)` + isolation preamble; returns `(stdout, value, error)`.
- `bridge.py` — `Bridge` with `req()/res()` over `multiprocessing.Pipe`; strict name allowlist.
- `astcap.py` — parse code, rewrite so the last expression / `cage.ret(x)` is captured; compute a
  structural hash for caching.
- `__init__.py` — `Sandbox.run`, `@cage.tool(...)` decorator, `Tool`, `Result`.

**Model adapter (the "plug the data feed in" layer):**
- `cage/adapters/openai.py` — calls `gpt-5.6-sol` with a system prompt that lists the *registered tool
  surface* (auto-generated from `@cage.tool` signatures) and instructs "emit a python program using
  `cage.tools`, end with `cage.ret(answer)`". Parses the returned code block and feeds `Sandbox.run`.
- Fallback strategy: if a model doesn't support code-mode, adapter switches to classic JSON tool-calls and
  the same `Sandbox` still runs the tool orchestration — one engine, two front-ends.

---

## 7. Data Feeds (we will plug these in)

| Feed | Source | How it plugs in | Env / config |
|------|--------|-----------------|--------------|
| **Model inference** | OpenAI `gpt-5.6-sol` (Jul 9 2026) | `adapters/openai.py` | `OPENAI_API_KEY`, `CAGE_MODEL=gpt-5.6-sol` |
| **Model-capability registry** | static JSON of which models are "code-mode" | adapter picks strategy | `cage/capabilities.json` (we author) |
| **Web search tool** | Brave/SerpAPI or `ddgs` | registered `@cage.tool` in parent | `BRAVE_API_KEY` |
| **SQL tool** | SQLite/Postgres connection | registered `@cage.tool` | `DATABASE_URL` |
| **Filesystem allowlist** | explicit dir list | passed to `Sandbox(allowed_paths=[...])` | `CAGE_ALLOWED_PATHS` |
| **Release/news signal** (optional, for relevance) | `lmmarketcap.com` / AI release trackers RSS | keeps `capabilities.json` fresh | scheduled job, out of MVP |

We do NOT hardcode any key. All feeds are env-driven so the package is safe to open-source.

---

## 8. Ordered Build Tasks (for the implementation agent)

1. Scaffold `pyproject.toml` (name `cage`, stdlib-only, optional `wasmtime` extra) + `tests/` skeleton.
2. `limits.py` — watchdog + `/proc` RSS reader + `Timeout`/`OOM` sentinels. (Unit-testable alone.)
3. `worker.py` — spawn + `unshare`/`setrlimit`/`PR_SET_PDEATHSIG` + stdout pipe capture.
4. `bridge.py` — parent↔child pipe protocol + name allowlist.
5. `astcap.py` — `cage.ret()` injection + last-value capture.
6. `__init__.py` — `Sandbox`, `@cage.tool`, `Tool`, `Result`; wire modules together.
7. `adapters/openai.py` + `capabilities.json` — the data-feed layer.
8. `examples/gpt56_loop.py` — raw `openai` SDK → `cage.run()` (no framework).
9. GitHub Action `cage-run` + README (leads with GPT-5.6 shift) + PyPI metadata.
10. `tests/test_sandbox.py` — timeout / OOM / tool bridge / stdout+value capture; add `cage bench`.

**Validation before shipping:**
- `pytest` green on all 4 isolation tests (must actually breach limits and recover).
- `python examples/gpt56_loop.py` runs a real GPT-5.6 code program and prints a structured `Result`.
- `pip install -e .` works with zero native build on Linux.
- `cage bench` shows <X ms overhead per tool call (microbenchmark, document the number).

---

## 9. Mode note (how to actually start building)

This session is **plan mode** — I can author specs/plans but cannot write source or run mutating
commands. To start building `cage`:

- **Option A (recommended):** I finalize this plan file (`plan_exit`), then you open a fresh session and ask
  "implement the cage plan" — an implementation-capable agent picks up `cage/` from the saved plan.
- **Option B:** Tell me directly "switch to build mode / start implementing" and confirm — if your Kilo
  client permits mode switch, I'll begin Task #1→#10 here. (I cannot self-elevate out of plan mode.)

Either way, the data feeds in §7 are already specified env-driven, so the build agent can wire them without secrets.

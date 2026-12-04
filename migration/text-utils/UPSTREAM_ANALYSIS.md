# Rust migration plan: open-notebook (Python)

1 package, 85 source files (17590 lines), 88 test files, 0 UI files, grouped into 12 units.

| Ready | Caution | Blocked | Keep in source language |
| ---: | ---: | ---: | ---: |
| 3 | 6 | 3 | 0 |

## Start here

Best first ports: safe to port (readiness) and worth porting (loops and string work, tests, size).

| # | Unit | Lines | Priority | Readiness | Tests | Bridge | Main risks |
| ---: | --- | ---: | ---: | ---: | ---: | --- | --- |
| 1 | `scripts/` | 124 | 80 | 96 | 0 | PyO3 | Regex features the `regex` crate lacks (1); Exceptions (1) |
| 2 | `open_notebook/` | 87 | 67 | 84 | 34 | PyO3 | Class inheritance (15); State outside the arguments (globals, environment) (1) |
| 3 | `open_notebook/podcasts/` | 363 | 58 | 59 | 12 | PyO3 | Hash iteration order (2); Async and promises (38); Dynamic typing (5) |

### `scripts/`

124 lines in 2 files, wave 0, priority 80, readiness 96, bridge **PyO3**.

- Leaf: imports no other unit.
- Regex features the `regex` crate lacks x1: `scripts/check_md_links.py:16`
- Exceptions x1: `scripts/check_md_links.py:39`

### `open_notebook/`

87 lines in 3 files, wave 0, priority 67, readiness 84, bridge **PyO3**.

- Leaf: imports no other unit.
- 34 test files import it directly.
- Class inheritance x15: `open_notebook/exceptions.py:4`, `open_notebook/exceptions.py:10`, `open_notebook/exceptions.py:16`
- State outside the arguments (globals, environment) x1: `open_notebook/config.py:27`

### `open_notebook/podcasts/`

363 lines in 3 files, wave 2, priority 58, readiness 59, bridge **PyO3**.

- 2 PyPI dependencies not in the crate table: check them by hand.
- Imports `open_notebook/`, `open_notebook/ai/`, `open_notebook/database/`, `open_notebook/domain/`: port them first, or port them together.
- 12 test files import it directly.
- Hash iteration order x2: `open_notebook/podcasts/models.py:46`, `open_notebook/podcasts/models.py:139`
- Async and promises x38: `open_notebook/podcasts/models.py:11`, `open_notebook/podcasts/models.py:21`, `open_notebook/podcasts/models.py:24`
- Dynamic typing x5: `open_notebook/podcasts/models.py:86`, `open_notebook/podcasts/models.py:156`, `open_notebook/podcasts/models.py:286`
- Class inheritance x3: `open_notebook/podcasts/models.py:39`, `open_notebook/podcasts/models.py:132`, `open_notebook/podcasts/models.py:225`
- Exceptions x10: `open_notebook/podcasts/audio_paths.py:57`, `open_notebook/podcasts/models.py:88`, `open_notebook/podcasts/models.py:104`

## Order by package

Packages come after the workspace packages they use. Inside a package, port by wave: a unit's imports are in earlier waves.

### 1. open-notebook (`.`, portable, 88 test files)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `scripts/` | ready | 124 | 96 | PyO3 | Regex features the `regex` crate lacks (1); Exceptions (1) |
| 0 | `run_api.py` | blocked | 22 | 87 | PyO3 | State outside the arguments (globals, environment) (3) |
| 0 | `open_notebook/` | ready | 87 | 84 | PyO3 | Class inheritance (15); State outside the arguments (globals, environment) (1) |
| 1 | `open_notebook/database/` | caution | 493 | 42 | PyO3 | String offsets and slicing (2); Async and promises (86) |
| 1 | `open_notebook/ai/` | caution | 2308 | 0 | PyO3 | String offsets and slicing (11); Hash iteration order (5) |
| 1 | `open_notebook/domain/` | caution | 1855 | 0 | PyO3 | Hash iteration order (7); String offsets and slicing (2) |
| 1 | `open_notebook/utils/` | caution | 2070 | 0 | PyO3 | Regex features the `regex` crate lacks (11); String offsets and slicing (8) |
| 2 | `open_notebook/podcasts/` | ready | 363 | 59 | PyO3 | Hash iteration order (2); Async and promises (38) |
| 2 | `open_notebook/graphs/` | caution | 878 | 27 | PyO3 | Hash iteration order (1); Async and promises (64) |
| 3 | `commands/` | caution | 1226 | 31 | PyO3 | Async and promises (115); Class inheritance (16) |
| 4 | `api/` | blocked | 2566 | 0 | PyO3 | Hash iteration order (2); Regexes built at runtime (1) |
| 4 | `api/routers/` | blocked | 5598 | 0 | PyO3 | String offsets and slicing (6); Hash iteration order (5) |

## PyPI dependencies

| Package | Units | Rust | Fit | Note |
| --- | ---: | --- | --- | --- |
| `fastapi` | 2 | - | none | Web framework: keep the app in Python. |
| `starlette` | 1 | - | none | Web framework: keep the app in Python. |
| `uvicorn` | 1 | axum | none | a server is an application rewrite, not a port |
| `langchain-core` | 5 | ? | unknown |  |
| `surreal-commands` | 5 | ? | unknown |  |
| `surrealdb` | 5 | ? | unknown |  |
| `content-core` | 3 | ? | unknown |  |
| `esperanto` | 3 | ? | unknown |  |
| `ai-prompter` | 1 | ? | unknown |  |
| `babel` | 1 | ? | unknown |  |
| `dotenv` | 1 | ? | unknown |  |
| `google` | 1 | ? | unknown |  |
| `langchain` | 1 | ? | unknown |  |
| `langchain-text-splitters` | 1 | ? | unknown |  |
| `langgraph` | 1 | ? | unknown |  |
| `packaging` | 1 | ? | unknown |  |
| `podcast-creator` | 1 | ? | unknown |  |
| `pycountry` | 1 | ? | unknown |  |
| `pydantic-core` | 1 | ? | unknown |  |
| `tiktoken` | 1 | ? | unknown |  |
| `pydantic` | 6 | serde, garde | partial | Validation errors will differ. |
| `cryptography` | 1 | ring, RustCrypto crates | partial |  |
| `numpy` | 1 | ndarray | partial | Broadcasting and dtype rules differ; check numerics. |
| `loguru` | 9 | tracing | good |  |
| `httpx` | 3 | reqwest | good |  |
| `requests` | 1 | reqwest | good |  |
| `tomli` | 1 | toml | good |  |

## Blocked

- `api/`: `fastapi` has no Rust equivalent.
- `api/routers/`: `fastapi` has no Rust equivalent.
- `run_api.py`: `uvicorn` has no Rust equivalent.

## Risk guide

- **String offsets and slicing** (High): Rust slices strings at UTF-8 byte offsets that fall on character boundaries. Convert offsets from the source's indexing units as needed and test with non-ASCII text.
- **Regex features the `regex` crate lacks** (High): Lookaround, backreferences and the `y` flag are not in the `regex` crate. Use `fancy-regex` for those patterns, or rewrite them, and test them on non-ASCII text: `\w`, `\b` and case-insensitive matching differ between engines even where a pattern compiles. JS `/i` without `u` never matches a non-ASCII letter to an ASCII one, Rust `(?i)` does (`ſ` matches `s`, the Kelvin sign `K` matches `k`): write `(?i-u)` or compare with `eq_ignore_ascii_case`.
- **Regexes built at runtime** (High): Patterns come from data or config, in the original language's regex syntax. Rust regex syntax differs, so user-visible behavior can change. Pin it with tests on real patterns.
- **Dynamic typing** (Medium): Values whose shape is checked at runtime need an explicit Rust enum or `serde_json::Value`.
- **Exceptions** (Low): Represent source exceptions with `Result`. Preserve the original exception type and message when errors cross the bridge.
- **Async and promises** (Medium): Promises become futures. Bridge with napi-rs `async fn` or `wasm-bindgen-futures`, or keep the async shell in JS and port the sync core.
- **Generators** (Medium): Lazy generators become iterators, or return a collected Vec across the bridge.
- **Class inheritance** (Medium): Class hierarchies become traits plus composition; `instanceof` checks become enums.
- **Reflection and prototypes** (Medium): Proxy, Reflect, Symbol and prototype tricks need a redesign, not a translation.
- **Number semantics** (Low): JS numbers are f64; bitwise ops truncate to i32; parseInt is lenient. Pick Rust integer types deliberately. Printing differs: `${n}` gives `1e+21`, `1e-7` and `0` for -0 where Rust's `{}` does not, so use `js::number_to_string`. `Math.round` rounds halves up (-2.5 gives -2), Rust's `round` away from zero: use `js::math_round`. `toFixed` rounds exact halves up ((2.5).toFixed(0) is "3"), Rust's `{:.0}` to even.
- **Division and modulo** (Medium): Python `//` and `%` floor toward negative infinity (the remainder takes the sign of the divisor); Rust `/` and `%` truncate. `div_euclid` and `rem_euclid` equal the floor forms only for a positive divisor (`7.div_euclid(-2)` is -3, Python's `7 // -2` is -4): write `q = a / b; if a % b != 0 && (a < 0) != (b < 0) { q - 1 }` and `r = a % b; if r != 0 && (r < 0) != (b < 0) { r + b }`, and record negative divisors. C division by zero is undefined.
- **Hash iteration order** (High): Set and map iteration order comes from the source language's hash function. A port cannot reproduce it: sort before output, or make the order part of the contract.
- **Concurrency** (Medium): Threads, goroutines and locks need a design in Rust (channels, Send/Sync), not a line-by-line translation; keep concurrency in the caller where possible.
- **Clock and random numbers** (Low): Results that depend on the time or on random numbers differ on every run, so a plain recording cannot pin them down. Record with `record --pin-clock` (TS/JS with the napi bridge, Python): `Date.now()`, `new Date()` and `Math.random` (`time.time`, `datetime.now` and `random`) then return fixed values during record, diff and gate, and the port reads the same ones from `src/port/pinned.rs` (`now_ms()`, `random()`, a documented mulberry32). Or pass the time and the seed in as parameters.
- **State outside the arguments (globals, environment)** (Medium): A function that reads or changes a module, package or global variable, or reads the environment, does not depend on its arguments alone: a port owns a second copy of the variable (other code of the source module no longer sees its changes) and a recording holds this machine's value. `bridge` keeps such an export in the source language; port it together with the state, or pass the state in as a parameter.

## Whole app

Shape: **server**.

| Entry point | Kind | Found from |
| --- | --- | --- |
| `api/main.py` | server | `FastAPI(` at api/main.py:279 |
| `run_api.py` | server | `uvicorn.run` at run_api.py:25 |
| `scripts/check_md_links.py` | cli | `if __name__ == "__main__"` at scripts/check_md_links.py:74 |
| `scripts/export_docs.py` | cli | `if __name__ == "__main__"` at scripts/export_docs.py:107 |

### Every dependency

| Dependency | Declared | Used by | Rust | Fit | Note |
| --- | --- | --- | --- | --- | --- |
| `fastapi` (also `starlette`) | yes | 2 | - | none | Web framework: keep the app in Python. |
| `uvicorn` | yes | 1 | axum | none | a server is an application rewrite, not a port |
| `langchain-core` | yes | 5 | ? | unknown |  |
| `surreal-commands` | yes | 5 | ? | unknown |  |
| `surrealdb` | yes | 5 | ? | unknown |  |
| `content-core` | yes | 3 | ? | unknown |  |
| `esperanto` | yes | 3 | ? | unknown |  |
| `ai-prompter` | yes | 1 | ? | unknown |  |
| `babel` | yes | 1 | ? | unknown |  |
| `dotenv` | no | 1 | ? | unknown |  |
| `google` | no | 1 | ? | unknown |  |
| `langchain` | yes | 1 | ? | unknown |  |
| `langchain-text-splitters` | yes | 1 | ? | unknown |  |
| `langgraph` | yes | 1 | ? | unknown |  |
| `packaging` | no | 1 | ? | unknown |  |
| `podcast-creator` | yes | 1 | ? | unknown |  |
| `pycountry` | yes | 1 | ? | unknown |  |
| `pydantic-core` | no | 1 | ? | unknown |  |
| `tiktoken` | yes | 1 | ? | unknown |  |
| `langchain-anthropic` | yes | 0 | ? | unknown |  |
| `langchain-google-genai` | yes | 0 | ? | unknown |  |
| `langchain-groq` | yes | 0 | ? | unknown |  |
| `langchain-mistralai` | yes | 0 | ? | unknown |  |
| `langchain-ollama` | yes | 0 | ? | unknown |  |
| `langchain-openai` | yes | 0 | ? | unknown |  |
| `langgraph-checkpoint-sqlite` | yes | 0 | ? | unknown |  |
| `python-dotenv` | yes | 0 | ? | unknown |  |
| `pydantic` | yes | 6 | serde, garde | partial | Validation errors will differ. |
| `cryptography` | no | 1 | ring, RustCrypto crates | partial |  |
| `numpy` | yes | 1 | ndarray | partial | Broadcasting and dtype rules differ; check numerics. |
| `loguru` | yes | 9 | tracing | good |  |
| `httpx` (also `requests`) | yes | 3 | reqwest | good |  |
| `tomli` | yes | 1 | toml | good |  |

### Pieces, in port order

- wave 0: `open_notebook/` (87 lines)
- wave 0: `run_api.py` (22 lines)
- wave 0: `scripts/` (124 lines)
- wave 1: `open_notebook/ai/`, `open_notebook/database/`, `open_notebook/domain/`, `open_notebook/utils/`, tangled: one piece (6726 lines)
- wave 2: `open_notebook/graphs/` (878 lines)
- wave 2: `open_notebook/podcasts/` (363 lines)
- wave 3: `commands/` (1226 lines)
- wave 4: `api/`, `api/routers/`, tangled: one piece (8164 lines)

### Decisions for the user

**D1** (shape): The app is a server, entered through api/main.py, run_api.py, scripts/check_md_links.py, scripts/export_docs.py. Port every entry point, in that shape?

> Yes: an axum front door (`app front-door`) takes the server over first

**D2** (blocked api/): api/ is blocked: `fastapi` has no Rust equivalent. Rework that part in Rust, or keep the unit outside?

> Research the blocker first; then port it with the piece that uses it

**D3** (blocked api/routers/): api/routers/ is blocked: `fastapi` has no Rust equivalent. Rework that part in Rust, or keep the unit outside?

> Research the blocker first; then port it with the piece that uses it

**D4** (blocked run_api.py): run_api.py is blocked: `uvicorn` has no Rust equivalent. Rework that part in Rust, or keep the unit outside?

> Research the blocker first; then port it with the piece that uses it

**D5** (dependency fastapi): No crate does what fastapi does (used by 2 units; Web framework: keep the app in Python). Reimplement what the app uses, or drop the feature?

> Reimplement only the part the app uses, proved by its recorded cases

**D6** (dependency uvicorn): No crate does what uvicorn does (used by 1 unit; a server is an application rewrite, not a port). Reimplement what the app uses, or drop the feature?

> Reimplement only the part the app uses, proved by its recorded cases

**D7** (dependency langchain-core): Which crate replaces langchain-core (used by 5 units)?

> Research it against primary sources into rust/research/langchain-core.md before porting what uses it

**D8** (dependency surreal-commands): Which crate replaces surreal-commands (used by 5 units)?

> Research it against primary sources into rust/research/surreal-commands.md before porting what uses it

**D9** (dependency surrealdb): Which crate replaces surrealdb (used by 5 units)?

> Research it against primary sources into rust/research/surrealdb.md before porting what uses it

**D10** (dependency content-core): Which crate replaces content-core (used by 3 units)?

> Research it against primary sources into rust/research/content-core.md before porting what uses it

**D11** (dependency esperanto): Which crate replaces esperanto (used by 3 units)?

> Research it against primary sources into rust/research/esperanto.md before porting what uses it

**D12** (dependency ai-prompter): Which crate replaces ai-prompter (used by 1 unit)?

> Research it against primary sources into rust/research/ai-prompter.md before porting what uses it

**D13** (dependency babel): Which crate replaces babel (used by 1 unit)?

> Research it against primary sources into rust/research/babel.md before porting what uses it

**D14** (dependency dotenv): Which crate replaces dotenv (used by 1 unit)?

> Research it against primary sources into rust/research/dotenv.md before porting what uses it

**D15** (dependency google): Which crate replaces google (used by 1 unit)?

> Research it against primary sources into rust/research/google.md before porting what uses it

**D16** (dependency langchain): Which crate replaces langchain (used by 1 unit)?

> Research it against primary sources into rust/research/langchain.md before porting what uses it

**D17** (dependency langchain-text-splitters): Which crate replaces langchain-text-splitters (used by 1 unit)?

> Research it against primary sources into rust/research/langchain-text-splitters.md before porting what uses it

**D18** (dependency langgraph): Which crate replaces langgraph (used by 1 unit)?

> Research it against primary sources into rust/research/langgraph.md before porting what uses it

**D19** (dependency packaging): Which crate replaces packaging (used by 1 unit)?

> Research it against primary sources into rust/research/packaging.md before porting what uses it

**D20** (dependency podcast-creator): Which crate replaces podcast-creator (used by 1 unit)?

> Research it against primary sources into rust/research/podcast-creator.md before porting what uses it

**D21** (dependency pycountry): Which crate replaces pycountry (used by 1 unit)?

> Research it against primary sources into rust/research/pycountry.md before porting what uses it

**D22** (dependency pydantic-core): Which crate replaces pydantic-core (used by 1 unit)?

> Research it against primary sources into rust/research/pydantic-core.md before porting what uses it

**D23** (dependency tiktoken): Which crate replaces tiktoken (used by 1 unit)?

> Research it against primary sources into rust/research/tiktoken.md before porting what uses it

**D24** (dependency langchain-anthropic): Which crate replaces langchain-anthropic (declared, no unit imports it)?

> Research it against primary sources into rust/research/langchain-anthropic.md before porting what uses it

**D25** (dependency langchain-google-genai): Which crate replaces langchain-google-genai (declared, no unit imports it)?

> Research it against primary sources into rust/research/langchain-google-genai.md before porting what uses it

**D26** (dependency langchain-groq): Which crate replaces langchain-groq (declared, no unit imports it)?

> Research it against primary sources into rust/research/langchain-groq.md before porting what uses it

**D27** (dependency langchain-mistralai): Which crate replaces langchain-mistralai (declared, no unit imports it)?

> Research it against primary sources into rust/research/langchain-mistralai.md before porting what uses it

**D28** (dependency langchain-ollama): Which crate replaces langchain-ollama (declared, no unit imports it)?

> Research it against primary sources into rust/research/langchain-ollama.md before porting what uses it

**D29** (dependency langchain-openai): Which crate replaces langchain-openai (declared, no unit imports it)?

> Research it against primary sources into rust/research/langchain-openai.md before porting what uses it

**D30** (dependency langgraph-checkpoint-sqlite): Which crate replaces langgraph-checkpoint-sqlite (declared, no unit imports it)?

> Research it against primary sources into rust/research/langgraph-checkpoint-sqlite.md before porting what uses it

**D31** (dependency python-dotenv): Which crate replaces python-dotenv (declared, no unit imports it)?

> Research it against primary sources into rust/research/python-dotenv.md before porting what uses it

**D32** (dependency pydantic): pydantic maps to serde, garde only in part (used by 6 units; Validation errors will differ). Use it?

> Use serde, garde, and record cases for the behavior it does not cover

**D33** (dependency cryptography): cryptography maps to ring, RustCrypto crates only in part (used by 1 unit). Use it?

> Use ring, RustCrypto crates, and record cases for the behavior it does not cover

**D34** (dependency numpy): numpy maps to ndarray only in part (used by 1 unit; Broadcasting and dtype rules differ; check numerics). Use it?

> Use ndarray, and record cases for the behavior it does not cover

**D35** (tangled units): open_notebook/ai/, open_notebook/database/, open_notebook/domain/, open_notebook/utils/ import each other (6726 lines). Port them as one piece?

> Yes: one piece in wave 1, no glue between its parts

**D36** (tangled units): api/, api/routers/ import each other (8164 lines). Port them as one piece?

> Yes: one piece in wave 4, no glue between its parts


# Why the previous TypeScript port is shorter

The compact port reviewed here, before the subsequent module splitting and
directory reorganization in `../js/src/`, was a rewrite of the imported JS
protocol, not a line-by-line translation of either Java or JS. Its shortness cannot establish
that features were preserved, and should not be explained only by comments.

## Measured size

The table records the compact port before that reorganization.
`npm run analyze:sources` scans the current production files in `../js/imported_src/`
and `../js/src/` (including `src/support/`), excluding test directories, generated
bundles and Closure Library itself; its current TS totals can therefore differ
from this historical snapshot. “Token lines” means physical lines containing non-comment,
non-whitespace scanner tokens; it is a size heuristic, not executable-statement
or semantic-equivalence coverage.

| Production set | Files | Physical lines | Token-bearing lines | Comment/blank-only lines |
| --- | ---: | ---: | ---: | ---: |
| Imported WebChannel JS | 12 | 6,085 | 2,755 | 3,330 |
| Previous compact TS | 9 | 1,190 | 1,115 | 75 |

The apparent reduction is 4,895 physical lines. About 3,255 of that difference
(roughly two thirds) is comment/blank-only lines. But another 1,640 token-bearing
lines disappeared too: the remaining source is about 40% as many code-bearing
lines as before. The compiler's Closure dependency graph and generated runtime
helpers are not included in these figures. Comparing against the much larger
compiled bundle would mix protocol code with those general-purpose facilities.

There are also different module boundaries and formatting styles. In particular:

- The old `WebChannelBase` plus transport wrapper became one `WebChannel` class.
  Handler/runtime-property classes and many getters/setters became closures or
  short methods; the pool's single-request/pool cases became one Set.
- Request-ready-state, framing and timeout handling were reorganized around a
  new incremental decoder and a shared completion path. This is substantive
  control-flow simplification, not removal of JSDoc alone.
- Native URL/JSON/Map/Set/XHR/Fetch and a small local event adapter replaced
  Closure infrastructure. Some equivalent functionality moved into native
  APIs instead of remaining source in the package.
- Logging/redaction infrastructure and obsolete browser compatibility branches
  were intentionally not reproduced. The previous browser policy and
  `Symbol.dispose` decision still apply. The full inherited Closure EventTarget
  API was not recreated by the small event adapter.

This explains much of the size difference; it does **not** prove that every
rewrite preserved runtime behavior.

## Concrete differences found

The following were checked against the archived original JS bundle using the
same fake clock, XHR/Fetch and page environment. They are behavioral differences
in the previous port, not merely stylistic changes. The experiment follows the
original behavior in these cases; its separate safety/lifecycle exceptions are
listed in [PORTING.md](PORTING.md#deliberate-limits-and-differences-requiring-review).

| Trigger | Original JS | Previous compact TS | Experiment |
| --- | --- | --- | --- |
| `concurrentRequestLimit: 0` | Uses default configuration | Constructor throws RangeError | Uses JS default |
| Server handshake negotiates `VER=7` | Opens and uses negotiated version in URLs | Rejects handshake with BAD_RESPONSE | Follows original negotiation behavior |
| Valid frame length written as `<length>e0` | `Number` accepts it and delivers the message | Decimal-digit-only check rejects the frame; receive path retries | Accepts it like JS |
| Malformed JSON chunk, then a valid chunk on the same backchannel | Isolates the parse exception and delivers the later chunk | Emits BAD_DATA and closes | Isolates the callback exception like JS |
| Fetch fast handshake has initial-response headers but no body activity yet | Waits for body activity before OPEN | Dispatches OPEN immediately on headers | Waits like JS |
| Relative endpoint `channel` on `/demo/index.html` | Uses `/channel` | Native document-relative URL resolves `/demo/channel` | Uses JS root-path semantics |

The permissive original handling is described here, not endorsed as a new
protocol design. In particular, the experiment does not introduce a version-7
codec: it preserves the original client's version field handling with its v8
codec. Likewise malformed JSON isolation follows the existing callback policy;
it is not presented as successful decoding.

`test/parity-gaps.test.cjs` compares the experiment and original directly for
these edge cases and additional routing/mutability paths. The Fetch header/body
timing comparison is in `test/fetch.test.cjs`. The compact port's constructors,
handshake checks, ChunkDecoder, onChunk exception path, makeUrl and onHeaders
show why it differs. The previous TS source has been left unchanged.

## How to explain this to a reviewer

The earlier port kept the common v8 protocol flows and had passing comparison,
local HTTP and Chromium smoke tests. Its much smaller size largely came from
removing documentation boilerplate, merging abstractions and using native
platform APIs. It also introduced validation and lifecycle policies which were
not completely identical to the original JS. Existing positive-path tests did
not establish full runtime/wire equivalence.

The new experiment addresses that reviewability problem by preserving the Java
class boundaries and operations, isolating host/Closure replacements behind
Support, and explicitly restoring browser-only JS paths. Compatibility is
checked against the original JS rather than treating the previous TS as the
oracle. Review should focus on the documented Java/JS differences, dependency
contracts and remaining limits; line count alone is not evidence either of
feature loss or of correctness.

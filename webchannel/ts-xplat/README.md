# TypeScript xplat experiment

This is a separate implementation for reviewing the Java `Support` architecture.
It does **not** replace `../js/src`, its package, demo, reference bundles or CI.
Its runtime source imports only files within this directory; it has no runtime
npm dependencies and does not load Closure, the Java implementation, or the
previous TypeScript implementation.

The protocol classes follow the neighboring
[Java xplat implementation](../java/src/main/java/com/google/net/webchannel/client/xplat/).
Class responsibilities, state fields, method order and control flow are kept
recognizable instead of merging the protocol, HTTP and public API classes.
Java syntax is translated to TypeScript; this is not a claim of a byte-for-byte
or mechanically identical translation. Browser additions and places where JS
semantics override Java are marked `JS:` and described in [PORTING.md](PORTING.md).

TypeScript module filenames follow the original JS convention: lowercase
concatenated names such as `webchannelbase.ts`, `channelrequest.ts` and
`support/browsersupport.ts`. Class/type names retain their normal casing;
Java source filenames referenced in the correspondence table remain unchanged.

```mermaid
flowchart TD
  Public[WebChannelBaseTransport / InternalChannel] --> Core[WebChannelBase / ChannelRequest / WireV8 / request pool]
  Core --> Support[Support: HTTP, URI, JSON, timers, logging, stats, environment]
  Browser[BrowserSupport: XHR / Fetch / native browser APIs] -. implements .-> Support
  Injected[Application or test Support] -. implements .-> Support
```

`src/xplat/support.ts` is the dependency boundary corresponding to `Support.java`.
It includes Java's URI, HTTP, decoder, debugging and recovery contracts, plus
JS-specific encoding, clocks, randomness, microtasks, throttling, environment
checks and termination. Local collection adapters preserve Java operations
without pulling Java-like third-party libraries into the protocol. The JSON
adapter converts only the protocol array levels to those adapters; delivered
messages become ordinary JS values. Public header/parameter/message maps stay
live views of the caller's objects.

The browser API stays compatible with JS (`open`, `send`, events and runtime
properties), including objects/Maps and raw strings. Java's public API only
accepts serialized strings; that restriction is not copied into TypeScript.

## Running

Reuse the existing checked compiler and Vite tooling; no install is required in
this directory. Follow the [existing dependency policy](../js/DEPENDENCY_POLICY.md)
when preparing those two separate npm projects:

```sh
cd webchannel/js
npm run deps:install
cd demo
npm run deps:install
cd ../../ts-xplat
npm run typecheck
npm test
npm run analyze:sources
npm run demo:dev
```

The experiment's demo imports `src/index.ts` from **this** implementation.
`npm run demo:build` writes its own ignored `demo/dist/` static site. Development
uses port 9000, so stop another demo server using that port first. Neither demo
command writes to `../js/demo/dist`.

To run the six optional Chromium checks, prepare an external Playwright module
as described in the [existing setup instructions](../js/demo/README.md#optional-browser-smoke-test),
then run **here**:

```sh
npm run test:browser -- --playwright /absolute/path/to/node_modules/playwright/index.mjs
```

This script starts its own loopback Vite servers and tests this experiment's
source and built demo against the public generator/echo endpoints. It writes
no screenshots, traces or result files. The Node tests use local fixtures;
only the optional browser command requires a public service.

For an application-supplied backend, implement `Support` and pass it through the
Java-shaped entry point:

```ts
import {WebChannelTransports} from './src/index.js';
const transport = WebChannelTransports.createTransport(applicationSupport);
const channel = transport.createWebChannel(endpoint, options);
```

As in Java, a supplied Support belongs to one channel's serialized execution
context. The default `createWebChannelTransport()` creates a fresh BrowserSupport
for each channel. `lib/` is generated ESM plus declarations, not a published
replacement package. The build/test commands reuse `../js` tooling and the
archived JS comparison fixture; those are development dependencies, not imports
from the runtime implementation.

## Review scope

[PORTING.md](PORTING.md) records class correspondence, dependency replacements,
compatibility choices and validation limits. [PREVIOUS_PORT_AUDIT.md](PREVIOUS_PORT_AUDIT.md)
explains the compact implementation's size reduction and concrete behavioral
differences discovered in this review. Passing the comparisons is evidence for
the covered paths, not proof of complete equivalence or approval to replace the
active implementation.

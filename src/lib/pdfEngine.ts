type LectorEngine = typeof import('@anaralabs/lector-engine');
type LectorWasm = typeof import('@anaralabs/lector-engine/vite-wasm');
type LectorSupport = typeof import('@anaralabs/lector-engine/support');

let supportPromise: Promise<LectorSupport> | null = null;
let enginePromise: Promise<{ engine: LectorEngine; wasm: LectorWasm }> | null = null;
let warmupPromise: Promise<void> | null = null;

export function loadPdfSupport(): Promise<LectorSupport> {
  if (!supportPromise) supportPromise = import('@anaralabs/lector-engine/support');
  return supportPromise;
}

export function loadPdfEngine(): Promise<{ engine: LectorEngine; wasm: LectorWasm }> {
  if (!enginePromise) {
    enginePromise = Promise.all([
      import('@anaralabs/lector-engine'),
      import('@anaralabs/lector-engine/vite-wasm'),
    ]).then(([engine, wasm]) => ({ engine, wasm }));
  }
  return enginePromise;
}

/**
 * Pre-compile PDFium and spawn one standby worker pair while the user is still
 * on the library list. The first preview then avoids the WASM/worker boot cost.
 * Nothing is downloaded for pages that contain no PDFs.
 */
export async function warmPdfEngine(): Promise<void> {
  if (warmupPromise) return warmupPromise;
  warmupPromise = (async () => {
    try {
      const support = await loadPdfSupport();
      if (!support.isEngineSupported()) return;
      const { engine, wasm } = await loadPdfEngine();
      engine.warmupWorkers({
        wasmUrl: wasm.default,
        modernWasmUrl: wasm.modernWasmUrl,
        pdfiumAssets: wasm.pdfiumAssets,
        pdfiumJsUrl: wasm.pdfiumJsUrl,
        workerUrls: wasm.workerUrls,
      });
    } catch {
      // The preview still lazy-loads the engine and falls back to the iframe.
    }
  })();
  return warmupPromise;
}

/** Cancel unclaimed standby workers when the library page unmounts. */
export function disposePdfWarmup(): void {
  warmupPromise = null;
  if (!enginePromise) return;
  void enginePromise
    .then(({ engine }) => engine.disposeWarmWorkers())
    .catch(() => undefined);
}

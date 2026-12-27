import { useEffect, useRef } from 'react';
import type { Viewer } from '@anaralabs/lector-engine';
import { loadPdfEngine, loadPdfSupport } from '../lib/pdfEngine';

interface PdfPreviewViewerProps {
  url: string;
  fileSize?: number;
  onReady: () => void;
  onFallback: () => void;
}

/**
 * Shared PDFium engine preview. It renders 512px tiles, opens the signed URL
 * with HTTP Range loading, fits the first page, and handles touch pinch/pan
 * internally. If the engine cannot start, the parent swaps in the iframe
 * fallback without losing any action button or the signed URL.
 */
export function PdfPreviewViewer({ url, fileSize, onReady, onFallback }: PdfPreviewViewerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const callbacksRef = useRef({ onReady, onFallback });

  useEffect(() => {
    callbacksRef.current = { onReady, onFallback };
  }, [onFallback, onReady]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;

    const controller = new AbortController();
    let disposed = false;
    let failed = false;
    let ready = false;
    let viewer: Viewer | null = null;

    const fail = () => {
      if (disposed || failed) return;
      failed = true;
      if (viewer) {
        viewer.destroy();
        viewer = null;
      }
      callbacksRef.current.onFallback();
    };

    void (async () => {
      try {
        const support = await loadPdfSupport();
        if (!support.isEngineSupported()) {
          fail();
          return;
        }
        const { engine, wasm } = await loadPdfEngine();
        if (disposed || failed) return;
        const instance = await engine.createViewer(container, url, {
          wasmUrl: wasm.default,
          modernWasmUrl: wasm.modernWasmUrl,
          pdfiumAssets: wasm.pdfiumAssets,
          pdfiumJsUrl: wasm.pdfiumJsUrl,
          workerUrls: wasm.workerUrls,
          rangeLoading: true,
          ...(typeof fileSize === 'number' && fileSize > 0 ? { fileSize } : {}),
          initialZoom: 'fit-page',
          initialPage: 0,
          credentials: 'omit',
          textLayer: true,
          // These are private exam papers; keep page bitmaps out of IndexedDB.
          tileCache: false,
          signal: controller.signal,
          onEvent: (event) => {
            if (disposed || failed) return;
            if (event.type === 'painted' && !ready) {
              ready = true;
              callbacksRef.current.onReady();
            } else if (event.type === 'error') {
              fail();
            }
          },
        });
        if (disposed || failed) {
          instance.destroy();
          return;
        }
        viewer = instance;
        await instance.loaded;
      } catch {
        fail();
      }
    })();

    return () => {
      disposed = true;
      controller.abort();
      if (viewer) {
        viewer.destroy();
        viewer = null;
      }
    };
  }, [fileSize, url]);

  return <div ref={containerRef} className="library-pdf library-pdf-viewer" />;
}

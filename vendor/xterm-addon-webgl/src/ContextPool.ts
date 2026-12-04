/**
 * Keeps the WebGL contexts of disposed renderers for the next renderer.
 *
 * A context cannot be freed on demand: dropping its canvas leaves it to a later garbage collection,
 * and losing it through WEBGL_lose_context does not take it off the browser's count either. Until
 * then it counts against the limit on contexts per page (16 in WebKit), past which the browser drops
 * the least recently drawn one - which may well belong to a live terminal, as switching between tabs
 * of ten panes disposes and creates about ten renderers each time. Reusing them keeps the number of
 * contexts at the number of renderers that were ever alive together.
 */

import { IWebGL2RenderingContext } from './Types';

export interface IPooledContext {
  canvas: HTMLCanvasElement;
  gl: IWebGL2RenderingContext;
}

const enum Constants {
  /** Enough for the renderers of one screen; a pooled context holds a 1x1 buffer and no resources. */
  MAX_POOLED = 12
}

const pool: (IPooledContext & { document: Document, preserveDrawingBuffer: boolean })[] = [];

export function takeContext(document: Document, preserveDrawingBuffer: boolean): IPooledContext | undefined {
  for (let i = pool.length - 1; i >= 0; i--) {
    const entry = pool[i];
    if (entry.gl.isContextLost()) {
      pool.splice(i, 1);
    } else if (entry.document === document && entry.preserveDrawingBuffer === preserveDrawingBuffer) {
      pool.splice(i, 1);
      return { canvas: entry.canvas, gl: entry.gl };
    }
  }
  return undefined;
}

/**
 * Must only be called once every resource of the previous owner has been deleted and its listeners
 * have been removed.
 */
export function returnContext(context: IPooledContext, document: Document, preserveDrawingBuffer: boolean): void {
  const { canvas, gl } = context;
  if (gl.isContextLost() || pool.length >= Constants.MAX_POOLED) {
    return;
  }
  gl.bindVertexArray(null);
  gl.useProgram(null);
  // Frees the drawing buffer; the next owner sizes the canvas anyway. Resizing to the size it
  // already has would not clear the previous terminal's pixels, so clear them explicitly.
  canvas.width = 1;
  canvas.height = 1;
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  canvas.removeAttribute('style');
  pool.push({ canvas, gl, document, preserveDrawingBuffer });
}

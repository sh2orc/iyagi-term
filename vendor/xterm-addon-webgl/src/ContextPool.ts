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
  MAX_POOLED = 12,
  /** The old buffer goes from shown to spare to freed, plus one to spare. */
  FRAMES_TO_PRESENT = 3
}

const pool: (IPooledContext & { document: Document, preserveDrawingBuffer: boolean })[] = [];

export function takeContext(document: Document, preserveDrawingBuffer: boolean): IPooledContext | undefined {
  for (let i = pool.length - 1; i >= 0; i--) {
    const entry = pool[i];
    if (entry.gl.isContextLost()) {
      pool.splice(i, 1);
      entry.canvas.remove();
    } else if (entry.document === document && entry.preserveDrawingBuffer === preserveDrawingBuffer) {
      pool.splice(i, 1);
      entry.canvas.remove();
      entry.canvas.removeAttribute('style');
      return { canvas: entry.canvas, gl: entry.gl };
    }
  }
  return undefined;
}

/**
 * Must only be called once every resource of the previous owner has been deleted and its listeners
 * have been removed. A context that is not `reusable` is only shrunk, like one that is lost or finds the
 * pool full.
 */
export function returnContext(context: IPooledContext, document: Document, preserveDrawingBuffer: boolean, reusable: boolean = true): void {
  const { canvas, gl } = context;
  // Frees the drawing buffer now, also of a context that is dropped: that one would keep a buffer as
  // large as its terminal until garbage collection. The next owner sizes the canvas anyway.
  canvas.width = 1;
  canvas.height = 1;
  if (!reusable || gl.isContextLost() || pool.length >= Constants.MAX_POOLED) {
    return;
  }
  gl.bindVertexArray(null);
  gl.useProgram(null);
  // Resizing to the size it already has would not clear the previous terminal's pixels, so clear them explicitly.
  gl.clearColor(0, 0, 0, 0);
  const entry = { canvas, gl, document, preserveDrawingBuffer };
  pool.push(entry);
  // WebKit keeps the last presented buffer, as large as the terminal was, until newer frames replace
  // it, and it presents only canvases that are in the document.
  canvas.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none';
  document.body.appendChild(canvas);
  let frames = 0;
  const present = (): void => {
    if (!pool.includes(entry)) {
      return;
    }
    if (frames++ === Constants.FRAMES_TO_PRESENT) {
      canvas.remove();
      return;
    }
    gl.clear(gl.COLOR_BUFFER_BIT);
    requestAnimationFrame(present);
  };
  present();
}

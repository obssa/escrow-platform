import qrcode from "qrcode-generator";

/**
 * A QR code drawn on the server as one SVG path (ADR 0006, section 3): no image service is asked, no script runs in
 * the browser, and the page works with JavaScript off. Error correction M, which survives a smudge or a crease.
 */
export interface QrDrawing {
  /** Modules on a side, without the quiet zone. */
  readonly size: number;
  /** The quiet zone around it, in modules: four, as the standard asks. */
  readonly margin: number;
  /** The dark modules, one `M x y h1 v1 h-1 z` square each, offset by the margin. */
  readonly path: string;
}

export const QR_MARGIN = 4;

/** The dark modules of the QR code of `text`, row by row. */
export function qrModules(text: string): readonly (readonly boolean[])[] {
  const code = qrcode(0, "M");
  code.addData(text, "Byte");
  code.make();
  const size = code.getModuleCount();
  return Array.from({ length: size }, (_, row) => Array.from({ length: size }, (_, col) => code.isDark(row, col)));
}

export function qrDrawing(text: string): QrDrawing {
  const modules = qrModules(text);
  const parts: string[] = [];
  modules.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) parts.push(`M${x + QR_MARGIN} ${y + QR_MARGIN}h1v1h-1z`);
    });
  });
  return { size: modules.length, margin: QR_MARGIN, path: parts.join("") };
}

import { readFile } from "node:fs/promises";

/**
 * Reads a text file given on the command line. Accepts UTF-8 with or without BOM and UTF-16 LE
 * with BOM, the defaults of Windows PowerShell 5 (`Out-File`, `>`, `Set-Content`).
 */
export async function readTextFile(path: string): Promise<string> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error(
      code === "ENOENT" ? `File not found: ${path}` : `Cannot read ${path}: ${code ?? error}`,
    );
  }
  return decodeText(bytes, path);
}

/** Decodes file bytes by their BOM (see `readTextFile`). */
export function decodeText(bytes: Uint8Array, name = "the file"): string {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b[0] === 0xff && b[1] === 0xfe) return b.subarray(2).toString("utf16le");
  if (b[0] === 0xfe && b[1] === 0xff) {
    throw new Error(`${name} is UTF-16 big endian; save it as UTF-8 or UTF-16 LE`);
  }
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return b.subarray(3).toString("utf8");
  return b.toString("utf8");
}

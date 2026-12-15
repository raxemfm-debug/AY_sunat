/**
 * Lectura de cabeceras PNG y JPEG para validar un logo antes de guardarlo:
 * formato real (por sus primeros bytes, no por la extensión), ancho y alto en píxeles.
 */
export type LogoMimeType = "image/png" | "image/jpeg";

export interface LogoImageInfo {
  mimeType: LogoMimeType;
  width: number;
  height: number;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function readPng(buffer: Buffer): LogoImageInfo | null {
  if (buffer.length < 33 || !PNG_SIGNATURE.every((byte, i) => buffer[i] === byte)) return null;
  // El primer bloque debe ser IHDR con ancho y alto (4 bytes cada uno, big endian).
  if (buffer.toString("latin1", 12, 16) !== "IHDR") return null;
  return { mimeType: "image/png", width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

/** Marcadores SOF que traen el tamaño de la imagen (excluye DHT C4, JPG C8 y DAC CC). */
const SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function readJpeg(buffer: Buffer): LogoImageInfo | null {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) return null;
    const marker = buffer[offset + 1];
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null; // fin o inicio de datos sin haber visto SOF
    const length = buffer.readUInt16BE(offset + 2);
    if (length < 2) return null;
    if (SOF_MARKERS.has(marker)) {
      if (offset + 9 > buffer.length) return null;
      return { mimeType: "image/jpeg", height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return null;
}

/** Formato y dimensiones de un PNG o JPEG; null si no es ninguno de los dos o está truncado. */
export function inspectLogoImage(buffer: Buffer): LogoImageInfo | null {
  return readPng(buffer) ?? readJpeg(buffer);
}

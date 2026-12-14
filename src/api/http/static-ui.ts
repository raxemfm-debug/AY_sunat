import { readFile, realpath } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";

/**
 * Sirve la interfaz web (HTML, JS y CSS sin paso de compilación) desde una carpeta del repositorio.
 *
 * - `/` entrega `index.html`; los recursos van bajo `/ui/...`.
 * - Solo se sirven extensiones conocidas y archivos dentro de la carpeta raíz (sin `..`, sin enlaces que salgan de ella).
 * - Los archivos son públicos: la interfaz no contiene datos; todo dato pasa por /api con sesión.
 * - Política de seguridad de contenido estricta: solo scripts y estilos del mismo origen, sin código en línea.
 */
export interface StaticUiOptions {
  rootDir: string;
}

export type StaticUiHandler = (method: string, pathname: string, response: ServerResponse) => Promise<boolean>;

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

export const UI_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const SAFE_SEGMENT = /^[A-Za-z0-9._-]{1,100}$/;

/** Traduce la ruta pedida a una ruta relativa segura dentro de la carpeta, o null si no corresponde a la interfaz. */
export function uiRelativePath(pathname: string): string | null {
  if (pathname === "/" || pathname === "/index.html") return "index.html";
  if (!pathname.startsWith("/ui/")) return null;
  const segments = pathname.slice("/ui/".length).split("/");
  if (segments.length === 0 || segments.length > 6) return null;
  for (const segment of segments) {
    if (!SAFE_SEGMENT.test(segment) || segment.startsWith(".")) return null;
  }
  const relative = segments.join("/");
  if (!(extname(relative).toLowerCase() in CONTENT_TYPES)) return null;
  // Las pruebas y la documentación de la carpeta no se publican.
  if (segments.includes("__tests__") || relative.endsWith(".md")) return null;
  return relative;
}

export function createStaticUi(options: StaticUiOptions): StaticUiHandler {
  const root = resolve(options.rootDir);
  let realRoot: string | null = null;

  return async (method, pathname, response) => {
    if (method !== "GET" && method !== "HEAD") return false;
    const relative = uiRelativePath(pathname);
    if (relative === null) return false;

    let body: Buffer;
    try {
      realRoot ??= await realpath(root);
      const target = await realpath(resolve(root, relative));
      if (target !== realRoot && !target.startsWith(realRoot + sep)) return false;
      body = await readFile(target);
    } catch {
      return false;
    }

    const extension = extname(relative).toLowerCase();
    const headers: Record<string, string> = {
      "content-type": CONTENT_TYPES[extension],
      "content-length": String(body.length),
      // Sin caché agresiva: al actualizar el repositorio el navegador revalida y toma la versión nueva.
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    };
    if (extension === ".html") {
      headers["content-security-policy"] = UI_CONTENT_SECURITY_POLICY;
      headers["x-frame-options"] = "DENY";
    }
    response.writeHead(200, headers);
    response.end(method === "HEAD" ? undefined : body);
    return true;
  };
}

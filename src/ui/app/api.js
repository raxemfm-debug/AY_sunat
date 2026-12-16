/**
 * Cliente de la API del mismo origen. El token de sesión vive en sessionStorage
 * (se borra al cerrar la pestaña) y viaja como `Authorization: Bearer`.
 */

const TOKEN_KEY = "aysunat.sesion";

export class ApiClientError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = "ApiClientError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function getToken() {
  try {
    return sessionStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setToken(token) {
  try {
    if (token) sessionStorage.setItem(TOKEN_KEY, token);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    // sin almacenamiento: la sesión dura lo que la página
  }
}

/** Mensaje claro para errores de red o del servidor. */
function networkError() {
  return new ApiClientError(0, "NETWORK_ERROR", "No se pudo conectar con el servidor. Revisa que `npm run api:dev` esté en marcha.");
}

export async function api(path, { method = "GET", body } = {}) {
  const headers = { accept: "application/json" };
  const token = getToken();
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";

  let response;
  try {
    response = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: "same-origin" });
  } catch {
    throw networkError();
  }

  const text = await response.text();
  let payload;
  try {
    payload = text ? JSON.parse(text) : undefined;
  } catch {
    payload = undefined;
  }

  if (!response.ok) {
    const error = payload?.error ?? {};
    const failure = new ApiClientError(response.status, error.code ?? "HTTP_ERROR", error.message ?? `Error ${response.status} del servidor.`, error.details);
    if (response.status === 429) failure.retryAfter = Number(response.headers.get("retry-after")) || undefined;
    if (response.status === 401 && token) {
      setToken(null);
      window.dispatchEvent(new CustomEvent("aysunat:session-expired"));
    }
    throw failure;
  }
  return payload;
}

/** Solicitud que devuelve un archivo (PDF, imagen). Los errores llegan como JSON igual que en api(). */
export async function apiBlob(path, { method = "GET", body } = {}) {
  const headers = {};
  const token = getToken();
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  let response;
  try {
    response = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: "same-origin" });
  } catch {
    throw networkError();
  }
  if (!response.ok) {
    let error = {};
    try {
      error = (await response.json())?.error ?? {};
    } catch {
      // sin cuerpo JSON
    }
    if (response.status === 401 && token) {
      setToken(null);
      window.dispatchEvent(new CustomEvent("aysunat:session-expired"));
    }
    throw new ApiClientError(response.status, error.code ?? "HTTP_ERROR", error.message ?? `Error ${response.status} del servidor.`, error.details);
  }
  return response.blob();
}
